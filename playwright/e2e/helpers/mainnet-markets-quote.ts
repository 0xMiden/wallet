import { expect, type Locator, type Page } from '@playwright/test';

export async function fillPublishedMarketsQuote(page: Page, input: Locator, amount: string, quoteUrl: string) {
  const [response] = await Promise.all([
    page.waitForResponse(
      response =>
        response.url() === quoteUrl &&
        response.request().method() === 'POST' &&
        response.request().postDataJSON()?.dry === true,
      { timeout: 25_000 }
    ),
    input.fill(amount)
  ]);
  expect(response.ok(), `Published Markets quote returned HTTP ${response.status()}`).toBe(true);
}
