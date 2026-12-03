# Vendored code

Third-party code the launcher loads, committed here so a run installs nothing in the target and needs no network.

## packages/

Cloudflare's Oxlint preset and the packages it imports, copied as published without their `node_modules` by `pnpm run vendor-typescript-lint` (`bin/vendor-typescript-lint.ts` in opencode-office) from the repository's pinned devDependencies; don't edit them by hand. The launcher copies this folder to a temporary `node_modules` on each run, so their own imports resolve.

| Package | Version | Licence | npm integrity |
|---|---|---|---|
| [@cloudflare/oxlint-config](https://www.npmjs.com/package/@cloudflare/oxlint-config) | 0.2.0 | Apache-2.0 (`packages/@cloudflare/oxlint-config/LICENSE`) | `sha512-HENc8yIzCuIPvUyQbX47UKv2kgA26iZt1XRsrlQXayJG6cWmBNlnHXfPy7oNCghqWpTBcbFRdGwsHd1Ahe3zhw==` |
| [@nkzw/oxlint-config](https://www.npmjs.com/package/@nkzw/oxlint-config) | 4.1.0 | MIT (`packages/@nkzw/oxlint-config/LICENSE`) | `sha512-uFJxSqD8LPGe+uYVh+EC9BwndUGr3h7+aHQhKcdUANNSV4c1vvRoOqqHUTlML5RnHtvABtapW1ZyY4gkz6sKOA==` |
| [@nkzw/eslint-plugin](https://www.npmjs.com/package/@nkzw/eslint-plugin) | 3.0.0 | MIT (`packages/@nkzw/eslint-plugin/LICENSE`) | `sha512-J6Ms/OzUxx7BNBggCKOqFWbESgAJYjvXvekCjjpxVJA2fBv5xOsC5P+2WDYqQUMCvDOU3GxBgG/jrmbqf+/wQA==` |
| [eslint-plugin-no-only-tests](https://www.npmjs.com/package/eslint-plugin-no-only-tests) | 3.4.0 | MIT (`packages/eslint-plugin-no-only-tests/LICENSE`) | `sha512-4S3/9Nb7A2tiMcpzEQE9bQSlpeOz6WJkgryBuou/SA8W2x2c8Zf4j0NvTKBjv6qNhF9T79tmkecm/0CHqV0UGg==` |

`@nkzw/oxlint-config/quality/` carries its own MIT licence: its rules are Dillon Mulroy's anti-slop rules, ported.

## effect/

Four Effect rules from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop) at commit `13909c9e07590f5a85d93c62712259fe14a883f7` (MIT, `effect/LICENSE`), with their TypeScript types removed and the `@oxlint/plugins` wrappers dropped, so they load as a plain plugin object. `prefer-effect-match` is left out. Maintained by hand; the vendor script doesn't touch it.
