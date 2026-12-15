import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const eslint = new ESLint({ cwd: fileURLToPath(new URL("../../../", import.meta.url)) });
const lint = async (filePath, source) => (await eslint.lintText(source, { filePath }))[0];

for (const [file, source] of [
    ["popup.mjs", "console.log(document.title, location.href, chrome.runtime.id);\n"],
    ["background.mjs", "console.log(chrome.runtime.id);\n"],
    ["core/rss.mjs", "console.log(document.title, location.href);\n"],
]) {
    test(`扩展运行时全局仅在对应源码生效：${file}`, async () => {
        const result = await lint(`extensions/rss-push/${file}`, source);
        assert.equal(result.errorCount, 0, JSON.stringify(result.messages));
    });
}

test("普通Node脚本不因扩展配置获得浏览器或chrome全局", async () => {
    const result = await lint(
        "scripts/rss-lint-scope-check.mjs",
        "console.log(chrome.runtime.id, document.title);\n",
    );
    assert.equal(result.errorCount, 2);
    assert.ok(result.messages.every((message) => message.ruleId === "no-undef"));
});

test("扩展service worker不获得页面DOM全局", async () => {
    const result = await lint(
        "extensions/rss-push/background.mjs",
        "console.log(document.title, location.href);\n",
    );
    assert.equal(result.errorCount, 2);
    assert.ok(result.messages.every((message) => message.ruleId === "no-undef"));
});

test("扩展内未声明的变量仍由no-undef拒绝", async () => {
    const result = await lint("extensions/rss-push/popup.mjs", "unknownRssGlobal();\n");
    assert.equal(result.errorCount, 1);
    assert.equal(result.messages[0].ruleId, "no-undef");
});
