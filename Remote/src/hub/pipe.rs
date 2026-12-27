//! How the hub and the DSH plugin that started it talk: frames on standard
//! input and output.
//!
//! `[u32 length][u32 channel][u8 kind][payload]`, big-endian, where the length
//! counts everything after itself. Channel 0 carries JSON control messages.
//! Every other channel is one stream to one device, numbered by the plugin,
//! and its data frames are the link's frames, unchanged.

use std::io;

use anyhow::Result;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::proto::MAX_PAYLOAD;

/// What a frame on the pipe means.
pub mod kind {
    /// Plugin: open this channel; the payload names the device and the request.
    pub const OPEN: u8 = b'o';
    /// Either: one frame of the stream.
    pub const DATA: u8 = b'd';
    /// Either: the oldest data frame of this channel is dealt with, so the
    /// other side may send more.
    pub const SENT: u8 = b's';
    /// Plugin: give the stream up. Hub: it is over, with the reason if it never began.
    pub const CLOSE: u8 = b'x';
    /// Either, on channel 0: a control message.
    pub const CONTROL: u8 = b'c';
}

const HEAD: usize = 5;

/// One frame of the pipe.
#[derive(Debug, PartialEq)]
pub struct Frame {
    pub channel: u32,
    pub kind: u8,
    pub payload: Vec<u8>,
}

/// The next frame, or `None` once the plugin is gone.
pub async fn read<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<Frame>> {
    let mut length = [0u8; 4];
    match reader.read_exact(&mut length).await {
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        other => other?,
    };
    let length = u32::from_be_bytes(length) as usize;
    if !(HEAD..=MAX_PAYLOAD + HEAD).contains(&length) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut head = [0u8; HEAD];
    reader.read_exact(&mut head).await?;
    let mut payload = vec![0u8; length - HEAD];
    reader.read_exact(&mut payload).await?;
    let [a, b, c, d, kind] = head;
    Ok(Some(Frame { channel: u32::from_be_bytes([a, b, c, d]), kind, payload }))
}

/// Sends frames to the plugin from any task, in order.
#[derive(Clone)]
pub struct Output(mpsc::Sender<Frame>);

impl Output {
    /// Write frames to `writer` until every handle is dropped.
    pub fn start<W: AsyncWrite + Send + Unpin + 'static>(mut writer: W) -> (Self, tokio::task::JoinHandle<io::Result<()>>) {
        let (sender, mut frames) = mpsc::channel::<Frame>(256);
        let task = tokio::spawn(async move {
            let mut buffer = Vec::new();
            while let Some(mut frame) = frames.recv().await {
                // Many small frames leave in one write.
                loop {
                    let length = u32::try_from(frame.payload.len() + HEAD).map_err(|_| io::ErrorKind::InvalidInput)?;
                    buffer.extend_from_slice(&length.to_be_bytes());
                    buffer.extend_from_slice(&frame.channel.to_be_bytes());
                    buffer.push(frame.kind);
                    buffer.append(&mut frame.payload);
                    if buffer.len() > 256 * 1024 {
                        break;
                    }
                    match frames.try_recv() {
                        Ok(next) => frame = next,
                        Err(_) => break,
                    }
                }
                writer.write_all(&buffer).await?;
                writer.flush().await?;
                buffer.clear();
                buffer.shrink_to(1024 * 1024);
            }
            Ok(())
        });
        (Self(sender), task)
    }

    /// Queue one frame. A plugin that is gone makes this a no-op: the hub ends
    /// when its input does.
    pub async fn send(&self, channel: u32, kind: u8, payload: Vec<u8>) {
        let _ = self.0.send(Frame { channel, kind, payload }).await;
    }

    pub async fn control<T: Serialize>(&self, message: &T) -> Result<()> {
        self.send(0, kind::CONTROL, serde_json::to_vec(message)?).await;
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frames_keep_their_order_and_borders() {
        let (near, mut far) = tokio::io::duplex(32);
        let (output, task) = Output::start(near);
        let sending = tokio::spawn(async move {
            for index in 0..200u32 {
                output.send(index, kind::DATA, vec![7; index as usize]).await;
            }
        });
        for index in 0..200u32 {
            let frame = read(&mut far).await.unwrap().unwrap();
            assert_eq!(frame, Frame { channel: index, kind: kind::DATA, payload: vec![7; index as usize] });
        }
        sending.await.unwrap();
        task.await.unwrap().unwrap();
        assert_eq!(read(&mut far).await.unwrap(), None);
    }

    #[tokio::test]
    async fn an_impossible_length_is_refused() {
        for length in [0u32, 4, u32::MAX] {
            let bytes = [length.to_be_bytes().as_slice(), &[0; 16]].concat();
            assert_eq!(read(&mut &bytes[..]).await.unwrap_err().kind(), io::ErrorKind::InvalidData);
        }
    }
}
