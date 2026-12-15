import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("MV3 最小权限：无 cookies / tabs / 固定全站权限 / 常驻 content scripts / 外部连接", async () => {
    const manifest = JSON.parse(await read("../manifest.json"));
    assert.equal(manifest.manifest_version, 3);
    assert.deepEqual(manifest.permissions, [
        "activeTab",
        "scripting",
        "storage",
        "contextMenus",
        "alarms",
    ]);
    assert.equal(manifest.permissions.includes("cookies"), false);
    assert.equal(manifest.permissions.includes("tabs"), false);
    assert.equal(manifest.host_permissions, undefined);
    assert.equal(manifest.content_scripts, undefined);
    assert.equal(manifest.externally_connectable, undefined);
    assert.equal(manifest.web_accessible_resources, undefined);
    assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://*/*"]);
    assert.equal(manifest.background.type, "module");
    assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/u);
});

test("popup 全中文语义表单、默认draft、不预勾选确认、无外部或内联脚本", async () => {
    const html = await read("../popup.html");
    const popup = await read("../popup.mjs");
    assert.match(html, /<html lang="zh-CN">/u);
    assert.match(html, /value="draft" selected/u);
    assert.match(html, /value="create-disabled"/u);
    assert.match(html, /未启用、未下载/u);
    assert.equal(/\bchecked\b/u.test(html), false);
    assert.equal(/<script[^>]*src=["']https?:/iu.test(html), false);
    assert.equal(/\son\w+=/iu.test(html), false);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)];
    assert.equal(scripts.length, 1);
    assert.match(scripts[0][1], /src="popup.mjs"/u);
    assert.equal(scripts[0][2].trim(), "");
    assert.equal(
        /innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage/u.test(popup),
        false,
    );
    assert.match(popup, /permissions\.request\(\{ origins: \[requestedPattern\] \}\)/u);
});
