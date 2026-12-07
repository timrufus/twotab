import assert from "node:assert/strict";
import { test } from "node:test";
import { getHostname } from "../extension/shared/urls.js";

test("domain matching ignores protocol, www, port and path", () => {
  assert.equal(getHostname("https://WWW.YouTube.com:443/watch?v=42#t=10"), "youtube.com");
  assert.equal(getHostname("http://youtube.com:8080/other"), "youtube.com");
});

test("subdomains and similar foreign hostnames remain distinct", () => {
  assert.equal(getHostname("https://music.youtube.com/"), "music.youtube.com");
  assert.equal(getHostname("https://youtube.com.example.org/"), "youtube.com.example.org");
  assert.equal(getHostname("https://youtu.be/42"), "youtu.be");
});

test("browser pages and invalid input cannot become an archive domain", () => {
  for (const value of [undefined, null, "", "youtube.com", "brave://settings", "chrome://newtab", "chrome-extension://test/archive", "file:///tmp/test", "javascript:alert(1)"]) {
    assert.equal(getHostname(value), null);
  }
});
