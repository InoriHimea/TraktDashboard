import test from "node:test";
import assert from "node:assert/strict";
import {
    InputError,
    hasAsciiControlCharacters,
    validateDashOrigin,
    validateFeedUrl,
} from "../core/urls.mjs";
import { buildPushInput, discoverRssLinks, parseTemplates } from "../core/rss.mjs";
import { FORM, TEMPLATES, UUID } from "./helpers.mjs";

const controls = [...Array(32).keys(), 127].map((code) => String.fromCharCode(code));
const rejected = (fn, code) =>
    assert.throws(fn, (error) => error instanceof InputError && error.code === code);

test("字符检查覆盖全部UTF-16码元，只识别C0/DEL，保持空串和emoji语义", () => {
    assert.equal(hasAsciiControlCharacters(""), false);
    assert.equal(hasAsciiControlCharacters("作品😀"), false);
    for (let code = 0; code <= 0xffff; code += 1) {
        const expected = code <= 31 || code === 127;
        const char = String.fromCharCode(code);
        assert.equal(hasAsciiControlCharacters(char), expected, `U+${code.toString(16)}`);
        assert.equal(
            hasAsciiControlCharacters(`作品😀${char}名称`),
            expected,
            `mixed U+${code.toString(16)}`,
        );
    }
});

test("全部ASCII C0/DEL在URL解析前拒绝，不能被trim或URL规范化吞掉", () => {
    for (const char of controls) {
        for (const value of [
            `${char}https://dash.example.test`,
            `https://dash.example.test${char}`,
            `https://dash.example.test/a${char}b`,
        ]) {
            rejected(() => validateDashOrigin(value), "INVALID_URL");
        }
        rejected(() => validateFeedUrl(`https://mikanani.me/RSS?value=a${char}b`), "INVALID_URL");
    }
});

test("全部ASCII C0/DEL仍拒绝进入模板名称、绑定作品名和别名", () => {
    for (const char of controls) {
        const text = `作品${char}名称`;
        rejected(
            () => parseTemplates({ data: [{ ...TEMPLATES[0], name: text }] }),
            "INVALID_BINDING",
        );
        rejected(
            () => buildPushInput({ ...FORM, title: text }, TEMPLATES, UUID),
            "INVALID_BINDING",
        );
        rejected(
            () => buildPushInput({ ...FORM, alias: text }, TEMPLATES, UUID),
            "INVALID_BINDING",
        );
    }
});

test("候选标签只移除ASCII C0/DEL，保留中文、emoji和原有Unicode边界", () => {
    const label = ` 标${controls.join("")}题😀\u0085\u009f `;
    const found = discoverRssLinks("https://mikanani.me/Home/", [{ href: "/RSS", label }]);
    assert.equal(found[0].label, "标题😀\u0085\u009f");
    assert.equal(
        parseTemplates({ data: [{ ...TEMPLATES[0], name: "作品\u0085\u009f😀" }] })[0].name,
        "作品\u0085\u009f😀",
    );
});

test("URL仍拒绝内部空格/反斜线，保留边界空格及百分号编码查询", () => {
    assert.equal(validateDashOrigin(" https://dash.example.test "), "https://dash.example.test");
    for (const value of ["https://mikanani.me/RSS?value=a b", "https://mikanani.me/RSS\\other"]) {
        rejected(() => validateFeedUrl(value), "INVALID_URL");
    }
    assert.equal(
        validateFeedUrl("https://mikanani.me/RSS?value=%00%1f%7f").url,
        "https://mikanani.me/RSS?value=%00%1f%7f",
    );
});
