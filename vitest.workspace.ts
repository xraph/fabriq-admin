// packages/client and packages/react use node:test directly and are run via
// pnpm --filter in the root `test` script.
export default ["packages/*", "!packages/client", "!packages/react", "apps/*", "plugins/*"]
