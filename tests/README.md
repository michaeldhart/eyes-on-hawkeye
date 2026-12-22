# Browser tests

One file per behavior, named `<what>.test.mjs`. Each exports a default async function that gets a
fresh Playwright `page` and the `baseURL` of the built site, and throws to fail:

```js
import assert from 'node:assert/strict';

export default async function ({ page }) {
  await page.goto('/about/');
  assert.equal(await page.locator('h1').count(), 1);
}
```

`bash scripts/verify.sh` and CI run them all. Nothing else needs registering.
