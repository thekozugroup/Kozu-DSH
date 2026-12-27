/** The words of the image and video rows. Titles and states read like those of DSH's own tool rows. */
export const en = {
  image: 'Generate image',
  video: 'Generate video',
  running: 'Running',
  stopped: 'Stopped',
  failed: 'Failed',
  input: 'IN',
  output: 'OUT',
  inspect: 'Inspect',
  loadingImage: 'Loading image…',
  loadingVideo: 'Loading video…',
  retryImage: 'Image failed to load; click to retry',
  retryVideo: 'Video failed to load; click to retry',
  goneImage: 'This image is no longer on this computer.',
  goneVideo: 'This video is no longer on this computer.',
}

export const zh: Record<Key, string> = {
  image: '生成图片',
  video: '生成视频',
  running: '运行中',
  stopped: '已停止',
  failed: '失败',
  input: '输入',
  output: '输出',
  inspect: '查看',
  loadingImage: '图片加载中…',
  loadingVideo: '视频加载中…',
  retryImage: '图片加载失败，点击重试',
  retryVideo: '视频加载失败，点击重试',
  goneImage: '这张图片已不在此电脑上。',
  goneVideo: '这个视频已不在此电脑上。',
}

export type Key = keyof typeof en
export type Translate = (key: Key) => string
