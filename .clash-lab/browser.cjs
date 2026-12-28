const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_CORE);
(async () => {
  let b;
  let stage = 'browser-open';
  const url = await new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (chunk) => data += chunk);
    process.stdin.on('end', () => resolve(new URL(data.trim())));
  });
  try {
    b = await chromium.launch({executablePath:'/usr/bin/google-chrome', headless:true, args:['--disable-gpu','--disable-background-networking','--no-proxy-server', '--disable-sync']});
    const ctx = await b.newContext({ locale:'zh-CN', viewport:{width:700,height:850} });
    await ctx.route('**/*', route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
    const p = await ctx.newPage();
    p.setDefaultTimeout(15_000);
    const response = await p.goto(url.href, {timeout:12000});
    assert.equal(response.status(), 200);
    console.log(url.protocol === 'https:' ? 'LAB public-200' : 'LAB lan-200');
    stage = 'browser-start';
    await p.locator('#go').click();
    stage = 'browser-select';
    await p.getByRole('button',{name:/ChatGPT Plus\s*\/\s*Pro/i}).click();
    await p.getByRole('button',{name:/Device code login/i}).click();
    stage = 'browser-code';
    const display = p.locator('.device code');
    const err = p.getByText(/未能登录 ChatGPT|Could not sign in to ChatGPT|fetch failed/i).first();
    await display.or(err).first().waitFor({state:'visible',timeout:18000});
    if (await display.isVisible()) {
      assert.match(await display.innerText(), /^[A-Z0-9]+-[A-Z0-9]+$/);
      const link = 'https://auth.openai.com/codex/device';
      assert.equal(await p.locator(`a[href="${link}"]`).getAttribute('href'), link);
      console.log('LAB browser-code');
    } else {
      console.log('LAB provider-error');
      process.exitCode = 3;
    }
  } catch {
    console.log('LAB wait-failed ' + stage);
    process.exitCode = 1;
  } finally {
    await b?.close();
  }
})();
