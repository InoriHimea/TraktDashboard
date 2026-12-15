import test from "node:test";
import assert from "node:assert/strict";
import {
    InputError,
    dashEndpoint,
    isPrivateHttpHost,
    permissionPattern,
    sourceForUrl,
    validateDashOrigin,
    validateFeedUrl,
    validateOpaqueToken,
} from "../core/urls.mjs";
import {
    buildPushInput,
    collectExplicitRssInPage,
    discoverRssLinks,
    parseTemplates,
} from "../core/rss.mjs";
import { FORM, TEMPLATES, UUID } from "./helpers.mjs";

const rejected = (fn, code) =>
    assert.throws(fn, (error) => error instanceof InputError && (!code || error.code === code));

test("Dash origin 规范化，权限按单一主机申请（fetch 仍保留端口）", () => {
    assert.equal(
        validateDashOrigin(" HTTPS://Dash.Example.test:8443/ "),
        "https://dash.example.test:8443",
    );
    assert.equal(
        permissionPattern("https://dash.example.test:8443"),
        "https://dash.example.test/*",
    );
    assert.equal(
        dashEndpoint("https://dash.example.test:8443", "push"),
        "https://dash.example.test:8443/rss-extension/push",
    );
    rejected(() => dashEndpoint("https://dash.example.test", "/steal"), "FORBIDDEN_ENDPOINT");
    rejected(() => dashEndpoint("https://dash.example.test/other", "push"), "ORIGIN_ONLY");
});

for (const value of [
    "https://dash.example.test/rss",
    "https://dash.example.test/?next=evil",
    "https://dash.example.test/#token",
    "https://user:password@dash.example.test",
    "javascript:alert(1)",
    "file:///tmp/rss",
    "//dash.example.test",
    "https:dash.example.test",
    "https://dash.example.test\\@evil.test",
    "https://dash.example.test/\n",
]) {
    test(`拒绝非 origin / 危险地址 ${JSON.stringify(value)}`, () => {
        rejected(() => validateDashOrigin(value));
    });
}

for (const host of [
    "127.0.0.1",
    "127.8.2.3",
    "localhost",
    "foo.localhost",
    "10.0.0.5",
    "192.168.1.2",
    "172.16.2.3",
    "172.31.255.254",
    "169.254.1.3",
    "[::1]",
    "[fd12::4]",
    "[fe80::1]",
]) {
    test(`HTTP 私网需要明确确认：${host}`, () => {
        assert.equal(isPrivateHttpHost(host), true);
        rejected(() => validateDashOrigin(`http://${host}:3000`), "HTTP_CONFIRMATION");
        assert.equal(
            validateDashOrigin(`http://${host}:3000`, { allowLocalHttp: true }),
            `http://${host}:3000`,
        );
    });
}
for (const host of [
    "example.com",
    "localhost.evil.test",
    "nas.lan",
    "8.8.8.8",
    "172.15.1.1",
    "172.32.1.1",
    "192.169.0.1",
    "0.0.0.0",
    "[2001:4860:4860::8888]",
]) {
    test(`公网或无法证明是内网的 HTTP 不能靠勾选放行：${host}`, () => {
        assert.equal(isPrivateHttpHost(host), false);
        rejected(
            () => validateDashOrigin(`http://${host}`, { allowLocalHttp: true }),
            "PUBLIC_HTTP",
        );
    });
}

test("配对 token 仅接受受限 rssx_ opaque 格式，不接受 NAS 密码 / JWT / 换行", () => {
    const token = `rssx_${"aB0_-".repeat(8)}aB0`;
    assert.equal(validateOpaqueToken(` ${token} `), token);
    for (const length of [1, 42, 44, 256]) {
        rejected(() => validateOpaqueToken(`rssx_${"A".repeat(length)}`), "INVALID_TOKEN");
    }
    for (const token of [
        "",
        "NAS-password",
        "eyJhbGciOiJIUzI1NiJ9.abc.def",
        "rssx_",
        "rssx_ok\r\nCookie:x",
        "rssx_hello world",
    ]) {
        rejected(() => validateOpaqueToken(token), "INVALID_TOKEN");
    }
});

test("RSS 只接受已知来源，包括 www 和爱恋 HTTP；不授予 / 抓取这些主机", () => {
    for (const host of [
        "mikanani.me",
        "www.mikanani.me",
        "mikanime.tv",
        "www.mikanime.tv",
        "kisssub.org",
        "www.kisssub.org",
    ]) {
        assert.ok(validateFeedUrl(`https://${host}/rss.xml?token=private`));
    }
    assert.equal(validateFeedUrl("http://kisssub.org/rss.xml").source, "kisssub");
    assert.equal(sourceForUrl("https://mikanime.tv/RSS/Bangumi"), "mikan");
    for (const value of [
        "https://mikanani.me.evil.test/rss",
        "https://evil.mikanani.me/rss",
        "https://kisssub.org:8443/rss.xml",
        "https://user:pass@mikanani.me/RSS",
        "https://mikanani.me/RSS#secret",
        "ftp://kisssub.org/rss.xml",
    ]) {
        rejected(() => validateFeedUrl(value));
    }
});

test("RSS 发现仅用明确路径 / alternate MIME，相对地址、去重、不跨来源、不猜 URL", () => {
    const links = [
        { href: "/RSS/Bangumi?bangumiId=12", label: "第一条" },
        { href: "/RSS/Bangumi?bangumiId=12", label: "相同地址" },
        {
            href: "/custom-subscription?token=private",
            rel: "alternate",
            type: "application/rss+xml; charset=utf-8",
        },
        { href: "https://mikanime.tv/rss.xml" },
        { href: "/Home/Bangumi/12", label: "RSS" },
        { href: "/fake", rel: "alternate", type: "text/html" },
        { href: "https://kisssub.org/rss.xml" },
        { href: "https://evil.test/rss.xml" },
        { href: "javascript:alert(1)" },
    ];
    const found = discoverRssLinks("https://mikanani.me/Home/Bangumi/12", links);
    assert.deepEqual(
        found.map((item) => item.url),
        [
            "https://mikanani.me/RSS/Bangumi?bangumiId=12",
            "https://mikanani.me/custom-subscription?token=private",
            "https://mikanime.tv/rss.xml",
        ],
    );
    assert.equal(found[1].label, "mikanani.me/custom-subscription");
    assert.deepEqual(
        discoverRssLinks("https://kisssub.org/", [{ href: "/rss.xml?keyword=test" }]).map(
            (item) => item.source,
        ),
        ["kisssub"],
    );
    assert.deepEqual(discoverRssLinks("https://mikanani.me/Home/", []), []);
    rejected(() => discoverRssLinks("https://evil.test/", links), "UNSUPPORTED_PAGE");
});

test("页面采集器不读取 cookie / 正文，只收链接属性，并丢弃非明确链接", () => {
    const previousDocument = globalThis.document;
    const previousLocation = globalThis.location;
    try {
        const attrs = (value) => ({ getAttribute: (name) => value[name] ?? null });
        globalThis.document = {
            get cookie() {
                throw new Error("Must not read cookies");
            },
            get body() {
                throw new Error("Must not read body");
            },
            querySelectorAll: () => [
                attrs({ href: "/RSS/Bangumi?bangumiId=42" }),
                attrs({ href: "/Home/Bangumi/42", title: "RSS" }),
            ],
        };
        globalThis.location = { href: "https://mikanani.me/Home/Bangumi/42" };
        const result = collectExplicitRssInPage();
        assert.equal(result.links.length, 1);
        assert.equal(result.links[0].href, "https://mikanani.me/RSS/Bangumi?bangumiId=42");
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousLocation === undefined) delete globalThis.location;
        else globalThis.location = previousLocation;
    }
});

test("同 origin 不同 feed 路径分别保留，不按来源域名合并", () => {
    const links = [{ href: "/RSS/Bangumi/1?token=test" }, { href: "/RSS/Bangumi/2?token=test" }];
    const found = discoverRssLinks("https://mikanani.me/Home/", links);
    assert.equal(found.length, 2);
    assert.deepEqual(
        found.map((item) => new URL(item.url).pathname),
        ["/RSS/Bangumi/1", "/RSS/Bangumi/2"],
    );
});

test("插件模板名称与 API 的 80 字符边界一致", () => {
    assert.equal(
        parseTemplates({ data: [{ ...TEMPLATES[0], name: "字".repeat(80) }] })[0].name.length,
        80,
    );
    rejected(
        () => parseTemplates({ data: [{ ...TEMPLATES[0], name: "字".repeat(81) }] }),
        "INVALID_BINDING",
    );
});

test("模板解析保留最小字段，不接受重复 ID 或未知 source", () => {
    assert.deepEqual(
        parseTemplates({ data: TEMPLATES.map((item) => ({ ...item, config: { ignored: true } })) }),
        TEMPLATES,
    );
    assert.deepEqual(parseTemplates({ data: [] }), []);
    rejected(() => parseTemplates({ data: [TEMPLATES[0], TEMPLATES[0]] }), "INVALID_RESPONSE");
    rejected(
        () => parseTemplates({ data: [{ id: 1, name: "bad", source: "evil" }] }),
        "INVALID_RESPONSE",
    );
    rejected(() => parseTemplates({ data: "not-array" }), "INVALID_RESPONSE");
});

test("RssPushInput 精确字段、别名默认作品名、默认 draft，忽略页面 origin / enabled 注入", () => {
    const input = buildPushInput(
        { ...FORM, origin: "https://evil.test", path: "/steal", enabled: true },
        TEMPLATES,
        UUID,
    );
    assert.deepEqual(input, {
        requestId: UUID,
        feedUrl: FORM.feedUrl,
        templateId: 1,
        mode: "draft",
        binding: {
            tmdbId: 12345,
            season: 1,
            title: "测试作品",
            aliases: ["测试作品"],
            confirmSingleSeasonFeed: true,
        },
    });
    assert.equal(
        buildPushInput({ ...FORM, mode: "create-disabled", alias: "别名" }, TEMPLATES, UUID).binding
            .aliases[0],
        "别名",
    );
    rejected(
        () => buildPushInput({ ...FORM, mode: "create-enabled" }, TEMPLATES, UUID),
        "INVALID_MODE",
    );
});

test("未经用户两项明确确认不可 POST；模板来源 / UUID 均受限", () => {
    rejected(
        () => buildPushInput({ ...FORM, confirmSingleSeasonFeed: false }, TEMPLATES, UUID),
        "SINGLE_SEASON_REQUIRED",
    );
    rejected(
        () => buildPushInput({ ...FORM, bindingConfirmed: false }, TEMPLATES, UUID),
        "BINDING_CONFIRMATION_REQUIRED",
    );
    rejected(
        () => buildPushInput({ ...FORM, templateId: 2 }, TEMPLATES, UUID),
        "TEMPLATE_MISMATCH",
    );
    rejected(() => buildPushInput(FORM, TEMPLATES, "new-on-each-retry"), "INVALID_REQUEST_ID");
});

test("绑定符合 M1 season1–99、title120、alias80、正 TMDB ID", () => {
    const valid = buildPushInput(
        { ...FORM, season: "99", title: "长".repeat(120), alias: "短".repeat(80) },
        TEMPLATES,
        UUID,
    );
    assert.equal(valid.binding.season, 99);
    for (const delta of [
        { season: "0" },
        { season: "100" },
        { tmdbId: "0" },
        { tmdbId: "1.5" },
        { title: "" },
        { title: "长".repeat(121) },
        { alias: "长".repeat(81) },
        { title: "长".repeat(81), alias: "" },
    ]) {
        rejected(() => buildPushInput({ ...FORM, ...delta }, TEMPLATES, UUID), "INVALID_BINDING");
    }
});

test("episodeStart/end 可一起省略，或完整1–9999、递增且最多200集", () => {
    const input = buildPushInput(
        { ...FORM, episodeStart: "1", episodeEnd: "200" },
        TEMPLATES,
        UUID,
    );
    assert.equal(input.binding.episodeEnd, 200);
    assert.equal(
        buildPushInput({ ...FORM, episodeStart: "9999", episodeEnd: "9999" }, TEMPLATES, UUID)
            .binding.episodeStart,
        9999,
    );
    assert.equal(
        Object.hasOwn(buildPushInput(FORM, TEMPLATES, UUID).binding, "episodeStart"),
        false,
    );
    for (const delta of [
        { episodeStart: "1" },
        { episodeEnd: "12" },
        { episodeStart: "12", episodeEnd: "1" },
        { episodeStart: "1", episodeEnd: "201" },
        { episodeStart: "9999", episodeEnd: "10000" },
    ]) {
        rejected(
            () => buildPushInput({ ...FORM, ...delta }, TEMPLATES, UUID),
            "INVALID_EPISODE_RANGE",
        );
    }
    rejected(
        () => buildPushInput({ ...FORM, episodeStart: "0", episodeEnd: "1" }, TEMPLATES, UUID),
        "INVALID_BINDING",
    );
});
