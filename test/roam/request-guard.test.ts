// 地址的规范化、请求范围和去掉密钥。

import assert from "node:assert/strict";
import { it } from "node:test";
import { guardedFetch, isSendable, isUnder, OutsideAddress, redactKey } from "../../src/roam/request-guard.ts";
import { parseRoot } from "../../src/service.ts";

it("去掉末尾的 / 和 /v1，保留路径前缀", () => {
	for (const [typed, root] of [
		["https://example.com", "https://example.com"],
		["  https://Example.com/v1/ ", "https://example.com"],
		["https://example.com/api/v1", "https://example.com/api"],
		["http://127.0.0.1:8317/", "http://127.0.0.1:8317"],
	]) assert.equal(parseRoot(typed!), root);
});

it("不接受其他协议、用户名、查询参数和片段", () => {
	for (const typed of ["", "example.com", "ftp://example.com", "https://", "https://u:p@example.com", "https://example.com/?a=1", "https://example.com/#a", "https://example.com?"]) {
		assert.equal(parseRoot(typed), undefined, typed);
	}
});

it("只放行服务地址下的请求", async () => {
	const root = "https://example.com/api";
	assert.ok(isUnder(new URL("https://example.com/api/v1/models"), root));
	for (const url of ["https://example.com/other", "https://example.com/apix/v1", "https://example.com/api/../secret", "http://example.com/api/v1", "https://evil.com/api/v1", "https://example.com:444/api/v1"]) {
		assert.ok(!isUnder(new URL(url), root), url);
	}
	let sent = 0;
	const fetch = guardedFetch(root, async () => {
		sent++;
		return new Response("ok");
	});
	await assert.rejects(fetch("https://evil.com/v1/models"), OutsideAddress);
	assert.equal(sent, 0);
	assert.equal(await (await fetch(`${root}/v1/models`)).text(), "ok");
});

it("去掉原样、URL 编码和 JSON 转义的密钥，太短的密钥只在独立出现时去掉", () => {
	assert.equal(redactKey('a sk+12/34"5 b', 'sk+12/34"5'), "a [redacted] b");
	assert.equal(redactKey("?key=sk%2B12%2F345", "sk+12/345"), "?key=[redacted]");
	assert.equal(redactKey('{"k":"sk\\"12345"}', 'sk"12345'), '{"k":"[redacted]"}');
	assert.equal(redactKey("the cat sat on a category", "cat"), "the [redacted] sat on a category");
	assert.equal(redactKey('{"k":"sk-end\\\\"}', "sk-end\\"), '{"k":"[redacted]"}');
	assert.equal(redactKey("bad key sk-end\\", "sk-end\\"), "bad key [redacted]");
	assert.equal(redactKey("bad key sk-test-0123... [truncated 90 chars]", "sk-test-0123456789"), "bad key [redacted]... [truncated 90 chars]");
	assert.equal(redactKey("bad key sk-test-0123", "sk-test-0123456789"), "bad key [redacted]");
	assert.equal(redactKey("nothing", ""), "nothing");
});

it("含换行或非 Latin-1 字符的密钥不能发送", () => {
	assert.ok(isSendable("sk-abc_123"));
	for (const key of ["a\nb", "a\u0000", "密钥", "a\u007f"]) assert.ok(!isSendable(key));
});
