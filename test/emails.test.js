import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addressChanged, confirmEmail, letterReady } from "../src/emails.js";

const openUrl = "https://talksoon.at/#/letter/3kmadeupkey22";
const unsubscribeUrl = "https://talksoon.at/#/unsubscribe/made-up?a=1&b=2";
const ready = (more) => letterReady({ openUrl, unsubscribeUrl, ...more });
const all = {
  ready: ready({ writtenOn: "2021-03-04" }),
  confirm: confirmEmail({ confirmUrl: "https://talksoon.at/#/confirm/made-up" }),
  changed: addressChanged({ settingsUrl: "https://talksoon.at/#/settings/reminders" }),
};

test("emails load nothing from the internet", () => {
  for (const { html, images } of Object.values(all)) {
    const sources = [...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(sources, images.map((i) => `cid:${i.cid}`));
    assert.doesNotMatch(html, /url\(|@import|<link|<script|srcset|background="/i);
    for (const { name, content, type } of images) {
      assert.equal(type, "image/png");
      assert.equal(content, readFileSync(new URL(`../src/email-art/${name}`, import.meta.url), "base64"));
    }
  }
});

test("emails link only to the addresses they're given", () => {
  const links = ({ html }) => new Set([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replaceAll("&#38;", "&")));
  assert.deepEqual(links(all.ready), new Set([openUrl, unsubscribeUrl]));
  assert.deepEqual(links(all.confirm), new Set(["https://talksoon.at/#/confirm/made-up"]));
  assert.deepEqual(links(all.changed), new Set(["https://talksoon.at/#/settings/reminders"]));
  for (const bad of ["http://talksoon.at/", "javascript:alert(1)", "/letter"])
    assert.throws(() => ready({ openUrl: bad }));
});

test("the plain text version has the same links and says who we are", () => {
  assert.ok(all.ready.text.includes(openUrl) && all.ready.text.includes(unsubscribeUrl));
  assert.ok(all.confirm.text.includes("https://talksoon.at/#/confirm/made-up"));
  assert.ok(all.changed.text.includes("https://talksoon.at/#/settings/reminders"));
  for (const { text, html } of Object.values(all)) {
    assert.match(text, /Talk Soon keeps letters people write to their future selves\./);
    assert.doesNotMatch(text, /[<>]|&#/);
    assert.match(html, /Talk Soon keeps letters/);
  }
});

test("a letter email shows the date it was written only when that's known", () => {
  assert.match(all.ready.text, /You wrote yourself a letter on March 4, 2021\./);
  assert.match(ready().text, /A letter from your past self is ready to open\./);
  assert.doesNotMatch(ready().text + ready().html, /undefined|null|Invalid/);
  assert.throws(() => ready({ writtenOn: "<b>soon</b>" }));
  assert.equal(ready({ test: true }).subject, "[Test] Told you we'd talk soon.");
});
