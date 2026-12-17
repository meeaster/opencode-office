owner
sed -i '2i\  office.typescript-lint.enable = true;' office.nix
activate
oxlint --version
mkdir -p "$HOME/project/node_modules"
cd "$HOME/project"
echo '{"compilerOptions":{"target":"es2022","strict":true}}' >tsconfig.json
echo 'Promise.resolve(42);' >bad.ts
status=0
typescript-lint bad.ts >diagnostic 2>&1 || status=$?
cat diagnostic
test "$status" = 1
grep -F 'typescript(no-floating-promises)' diagnostic
pass "oxlint with the vendored preset and real tsrs-lint catches a floating promise"
echo 'export const answer = 42;' >good.ts
typescript-lint good.ts
pass "clean file passes"
