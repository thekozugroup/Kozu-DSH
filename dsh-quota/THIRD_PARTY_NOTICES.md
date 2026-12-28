# Third-party notices

Quota contains code adapted from the three projects below. All use the MIT License, printed once at the end.

## dsh-plugin-subscriptions

Copyright (c) 2026 V1ki. <https://github.com/V1ki/dsh-plugin-subscriptions>

- `plugin/client/Chart.tsx` and `niceTicks` in `plugin/client/format.ts`: the daily chart and its axis steps.
- `plugin/client/index.tsx`: how the page and its sidebar row are registered.
- `plugin/subscriptions/`: pooling, sign-in, resets, and the Codex and Grok models. Each file that holds adapted code says so at its top.
- `plugin/lib/media/xai.js`: the requests for Grok images and videos.

## opencodex

Copyright (c) 2026 opencodex contributors. <https://github.com/lidge-jun/opencodex>

- `plugin/subscriptions/logins.ts`, `providers.ts` and `resets.ts`: logins, quota and resets.
- `plugin/subscriptions/models/tools.ts`: tool schemas, from `src/adapters/responses-tool-schema.ts` and `src/adapters/xai-tool-schema.ts`.
- `plugin/subscriptions/models/answer.ts`: the repeated text of the Grok proxy, from `src/server/grok-upstream-envelope-echo.ts`.
- `plugin/subscriptions/models/services.ts`: the headers of the Grok proxy, from `src/providers/xai-transport.ts`.
- `plugin/lib/media/xai.js`: the requests for Grok images and videos.

## DeepSeek Harness

Copyright (c) 2026 DeepSeek

- `plugin/client/quota.css`: sizes, spacing and colours follow the styles of its built-in pages.

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
