/** The page's words. */
export const en = {
  title: 'Token',
  loading: 'Loading…',
  slow: 'This is taking longer than usual…',
  tryAgain: 'Try again',
  old: 'Last updated {time}.',

  // What went wrong, and what to do about it
  refused: '{message}',
  internal: 'Token could not read its figures. Try again. If this message comes back, restart DeepSeek Harness.',
  unreachable: 'DeepSeek Harness did not answer. Check that it is still running, then try again.',
  engineFailed: 'Token cannot shorten or count tool results right now. Restart DeepSeek Harness. If this message comes back, uninstall Token and install it again.',
  settingsGone: 'Token is not running. Restart DeepSeek Harness. If this message comes back, uninstall Token and install it again.',
  notSaved: 'This setting was not saved. Try again.',
  readOnly: 'These settings are read-only here.',

  // What was left out
  heading: 'Tool results in the last 30 days',
  left: 'Left out',
  leftHint: 'An estimate of the text the model did not have to read. Tokens are words or parts of words.',
  read: 'Read by the model',
  figure: 'About {tokens} tokens, {share}',
  none: 'None',
  nothingCounted: 'Nothing counted yet.',
  whatCounts: 'The next tool result in any session is counted here.',
  countedSince: 'Counting started {day}. Earlier use is not included.',
  daily: 'Daily tokens in tool results',
  dailyHelp: 'Use the left and right arrow keys to read each day.',
  period: 'Total',
  unit: 'Tokens',
  byTool: 'By tool',
  tool: 'Tool',
  commands: 'Commands',
  searches: 'Searches',
  lists: 'File lists',
  files: 'Files',
  web: 'Web',
  mcp: 'MCP tools',
  other: 'Other tools',

  // Settings
  settings: 'Settings',
  shortenResults: 'Shorten tool results',
  shortenResultsHint: 'The model reads a shorter version of what commands, searches and other tools return, and can look up the rest. Files it opens keep every line.',
  shortAnswers: 'Keep answers short',
  shortAnswersHint: 'Asks the model to answer only what you asked, and to name the file and line instead of repeating code it changed.',
  lessCode: 'Write less code',
  lessCodeHint: 'Asks the model to use what your project already has first, and to add no options you did not ask for. New code still gets a small test.',
  modes: 'In Chat mode and Minimal mode, the model is not asked for short answers or less code.',

  // On DSH's Plugins page
  summary: 'See what was left out and change the settings on the Token page in the sidebar.',
  openPage: 'Open Token',
} as const
export type Key = keyof typeof en
export type Translate = (key: Key, params?: Record<string, string>) => string
