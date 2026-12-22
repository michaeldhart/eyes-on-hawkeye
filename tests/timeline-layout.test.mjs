// The timeline is horizontal on wide screens and vertical on phones, with every dot reachable (#46).
import assert from 'node:assert/strict';

async function measure(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.goto('/timeline/');
  await page.locator('#timeline .dot').first().waitFor();
  return page.locator('#timeline').evaluate((box) => {
    const dots = [...box.querySelectorAll('.dot')].map((d) => d.getBoundingClientRect());
    const edge = box.getBoundingClientRect().left + box.clientWidth;
    return {
      sideways: box.scrollWidth > box.clientWidth,
      downward: box.scrollHeight > box.clientHeight,
      clipped: dots.filter((d) => d.right > edge + 0.5).length,
    };
  });
}

export default async function ({ page }) {
  const wide = await measure(page, 1280, 800);
  assert.ok(wide.sideways && !wide.downward, 'wide screens scroll sideways only');

  const phone = await measure(page, 390, 844);
  assert.ok(phone.downward && !phone.sideways, 'phones scroll up and down only');
  assert.equal(phone.clipped, 0, 'no dot is cut off on a phone');

  await page.locator('#timeline .dot').first().click();
  const card = await page.locator('#preview').boundingBox();
  assert.ok(card.y < 844, 'the card is on screen after tapping a dot');
}
