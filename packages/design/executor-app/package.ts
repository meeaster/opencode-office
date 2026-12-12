// The design package's settings as office.ts resolves them. `office apps deploy` sends a copy
// generated from the office's own settings in place of this file, which holds the package's
// defaults with the same shape, for type-checking.
export const settings = {
  port: 41_441,
  url: "",
  executor_app: false,
  oauth: true,
};
