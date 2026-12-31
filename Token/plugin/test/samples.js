// What programs print, in the size the tests need.

const two = number => String(number).padStart(2, '0')
/** The log of a server. `other` replaces lines, by their index. */
export const serverLog = (count, other = {}) => Array.from({ length: count }, (_, index) => other[index]
  ?? `2026-03-04T10:${two(Math.floor(index / 60) % 60)}:${two(index % 60)}.${String((index * 37) % 1000).padStart(3, '0')}Z INFO  [http] GET /api/items/${index} 200 ${7 + index % 40}ms`).join('\n')

/** A run of tests in which every tenth one fails, each for its own reason. */
export const testRun = count => [
  '> shop@1.0.0 test', '> node --test', '',
  ...Array.from({ length: count }, (_, index) => index % 10 === 9
    ? [`✖ price ${index} is rounded (0.${index}ms)`, `  AssertionError [ERR_ASSERTION]: Expected ${index}.5 to equal ${index}`, `      at TestContext.<anonymous> (file:///shop/test/price.test.js:${index + 3}:10)`]
    : [`✔ price ${index} is rounded (0.${index}ms)`]).flat(),
  `ℹ tests ${count}`, `ℹ pass ${count - Math.floor(count / 10)}`, `ℹ fail ${Math.floor(count / 10)}`,
].join('\n')

/** A list as an API returns it. */
export const items = count => JSON.stringify(Array.from({ length: count }, (_, index) => ({ id: index, name: `item ${index}`, state: index % 3 ? 'open' : 'closed', price: index * 1.5 })), null, 2)

/** Text that no pass of the engine knows. */
export const prose = count => Array.from({ length: count }, (_, index) => `Chapter ${index} speaks of ${['rain', 'tea', 'maps', 'rivers'][index % 4]} and of the ${['old', 'quiet', 'narrow'][index % 3]} street number ${index * 7}.`).join('\n')
