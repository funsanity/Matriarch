import { expect, test } from 'bun:test';
import { coverage, hunkHashes } from '../src/fingerprint';

const diffA = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ function f() {
   const x = 1;
-  return x;
+  const y = x + 1;
+  return y;
@@ -40,2 +41,2 @@
-old()
+newCall()
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,1 @@
-a
+b
`;

const diffAShiftedLines = diffA
  .replace('@@ -10,3 +10,4 @@ function f() {', '@@ -20,3 +20,4 @@ function f() {')
  .replace('@@ -40,2 +41,2 @@', '@@ -77,2 +78,2 @@')
  .replace('+  const y = x + 1;', '+    const y = x  +  1;');

test('每个 hunk 一个哈希', () => {
  expect(hunkHashes(diffA)).toHaveLength(3);
});

test('rebase 后（行号与缩进变化）hunk 哈希不变', () => {
  expect(hunkHashes(diffAShiftedLines)).toEqual(hunkHashes(diffA));
});

test('内容不同哈希不同', () => {
  expect(hunkHashes(diffA.replace('+b', '+c'))[2]).not.toBe(hunkHashes(diffA)[2]);
});

test('忽略纯空白 hunk', () => {
  const d = `--- a/x\n+++ b/x\n@@ -1,1 +1,2 @@\n a\n+   \n`;
  expect(hunkHashes(d)).toHaveLength(0);
});

test('coverage 计算', () => {
  expect(coverage(['a', 'b', 'c', 'd'], new Set(['a', 'b', 'c']))).toBe(0.75);
  expect(coverage([], new Set(['a']))).toBe(0);
});
