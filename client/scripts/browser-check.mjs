/**
 * Opens the production build in a real browser and fails on what the unit tests
 * and the HTML smoke test cannot see: scenes that crash, failed requests, content
 * that never appears, sideways scroll, a paper receipt that cannot be torn or that
 * traps a finger trying to scroll. Needs `npm run build` first and Google
 * Chrome installed. It starts its own server, so a stale one cannot answer for it.
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";

const PORT = process.env.PORT ?? "3101";
const BASE_URL = `http://localhost:${PORT}`;
const LOCALES = ["es", "en"];
const SCREENS = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
};
const SECTIONS = ["top", "work", "trajectory", "contact"];
/** Everything the scenes hide or hold out of place until it arrives. A selector matching nothing is a failure too. */
const REVEALED = [
  "[data-word]",
  "[data-pos-line]",
  "[data-pos-body]",
  "[data-pos-shot]",
  "[data-receipt]",
  "[data-rise]",
  "[data-layer]",
  "[data-line]",
  "[data-value]",
  // Earlier roles dim once out of focus, but the last one rests fully visible.
  "[data-role]:last-child",
  ".chapter-foot > *",
  ".more-row",
  ".number-text",
  ".role-date",
  ".role-name",
  ".role-place",
  ".role-list",
  ".role-list > li",
  ".contact-email",
  ".contact-actions",
  ".contact-links",
  ".contact-links > p",
];
const STARTUP_MS = 30_000;
const SETTLE_MS = 15_000;

const problems = [];
const report = (where, message) => problems.push(`${where}: ${message}`);

/** Scenes settle on their own time, and slower on a busy machine: wait for the state, then judge it. */
const settles = (page, check) =>
  page.waitForFunction(check, undefined, { timeout: SETTLE_MS }).then(
    () => true,
    () => false,
  );

/** A remote picture goes through the local optimizer, so its failures look like the build's own. */
const isRemotePicture = ({ pathname, searchParams }) => pathname === "/_next/image" && Boolean(searchParams.get("url")?.startsWith("http"));

const watchForErrors = (page, where) => {
  page.on("pageerror", (error) => report(where, `uncaught error: ${error.message}`));
  page.on("console", (message) => {
    const source = message.location().url;
    const url = source ? new URL(source) : null;
    if (message.type() !== "error" || (url && (url.origin !== BASE_URL || isRemotePicture(url)))) return;
    report(where, `console error: ${message.text()}`);
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    const status = response.status();
    if (url.origin !== BASE_URL || status < 400) return;
    // A 5xx on a remote picture is its host's outage. A 4xx is ours, such as a wrong image config.
    if (isRemotePicture(url) && status >= 500) return;
    report(where, `${status} on ${response.url().replace(BASE_URL, "")}`);
  });
};

/**
 * The page's requests to other sites are answered here: it loads the real
 * analytics tag, which these visits would pollute, and a third party's outage
 * must not fail a pull request. This cannot reach what the Next server fetches
 * for remote pictures, nor Chrome's own background traffic. Neither can fail the
 * check or touch analytics.
 */
const openPage = async (browser, where, options) => {
  const context = await browser.newContext(options);
  await context.route(
    (url) => url.origin !== BASE_URL,
    (route) => route.fulfill({ status: 204 }),
  );
  const page = await context.newPage();
  watchForErrors(page, where);
  return { context, page };
};

const scrollThrough = async (page) => {
  const { height, step } = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    step: window.innerHeight / 2,
  }));
  for (let y = 0; y <= height; y += step) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(80);
  }
};

/** Runs in the page. Roles dim on purpose once they are out of focus, so opacity is only read up to the role. */
const findHidden = (selectors) => {
  const isHidden = (element) => {
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || /100%/.test(style.clipPath)) return true;
    const { m41, m42 } = new DOMMatrix(style.transform);
    if (Math.abs(m41) > 2 || Math.abs(m42) > 2) return true;
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      if (node !== element && node.matches("[data-role]")) break;
      if (parseFloat(getComputedStyle(node).opacity) < 0.5) return true;
    }
    return false;
  };
  return selectors.flatMap((selector) => {
    const elements = [...document.querySelectorAll(selector)];
    if (elements.length === 0) return [`${selector} matches nothing`];
    const hidden = elements.filter(isHidden).length;
    return hidden > 0 ? [`${selector} (${hidden})`] : [];
  });
};

const checkAllVisible = async (page, where, selectors) => {
  const check = `(${findHidden})(${JSON.stringify(selectors)}).length === 0`;
  if (!(await settles(page, check))) {
    const hidden = await page.evaluate(findHidden, selectors);
    report(where, `content stayed hidden: ${hidden.join(", ")}`);
  }
};

const checkStructure = async (page, where) => {
  const found = await page.evaluate((sections) => ({
    headings: document.querySelectorAll("h1").length,
    missing: sections.filter((id) => !document.getElementById(id)),
  }), SECTIONS);
  if (found.headings !== 1) report(where, `expected one h1, found ${found.headings}`);
  if (found.missing.length) report(where, `missing sections: ${found.missing.join(", ")}`);
};

const checkNoSidewaysScroll = async (page, where) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 0) report(where, `the page scrolls sideways by ${overflow}px`);
};

const checkCv = async (page, where) => {
  const hrefs = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href$=".pdf"]')].map((link) => link.getAttribute("href")))]);
  if (hrefs.length === 0) return report(where, "no link to the CV");
  for (const href of hrefs) {
    const response = await page.request.get(`${BASE_URL}${href}`);
    const type = response.headers()["content-type"] ?? "";
    if (!response.ok() || !type.includes("pdf")) report(where, `the CV at ${href} answered ${response.status()} ${type}`);
  }
};

/** These visits read the HTML receipt, whatever graphics this machine has: the paper one has its own check. */
const withoutPaper = (page) =>
  page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return type === "webgl2" ? null : original.call(this, type, ...rest);
    };
  });

/** The site asks not to get slow, emulated graphics, and those may be all a test machine has. */
const withPaper = (page) =>
  page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, options) {
      return original.call(this, type, options && { ...options, failIfMajorPerformanceCaveat: false });
    };
  });

const checkWithMotion = async (browser, locale, screen, viewport) => {
  const where = `/${locale} ${screen}`;
  const { context, page } = await openPage(browser, where, { viewport });
  await withoutPaper(page);
  await page.goto(`${BASE_URL}/${locale}`, { waitUntil: "networkidle" });

  await checkStructure(page, where);
  await checkCv(page, where);

  // useScene drops this class when a scene crashes, so the page still reads fine but no longer animates.
  await scrollThrough(page);
  if (!(await page.evaluate(() => document.documentElement.classList.contains("motion")))) {
    report(where, "the scenes did not run");
  }
  if (!(await settles(page, () => document.querySelector("[data-road-line]")?.style.strokeDashoffset === "0"))) {
    report(where, "the career road was not drawn to its end");
  }
  const allStops = () => document.querySelectorAll("[data-road-stop].is-reached").length === document.querySelectorAll("[data-role]").length;
  if (!(await settles(page, allStops))) report(where, "the road did not reach every role");
  await checkAllVisible(page, where, REVEALED);
  const pictures = () => {
    const images = [...document.querySelectorAll(".chapter-frame img, .pos-shot img")];
    return images.length > 0 && images.every((image) => image.complete && image.naturalWidth > 0);
  };
  if (!(await settles(page, pictures))) report(where, "a project picture did not load");

  await checkNoSidewaysScroll(page, where);
  await context.close();
};

/** Without motion the road is off and everything must be readable from the start, scrolled or not. */
const checkReducedMotion = async (browser, locale, viewport) => {
  const where = `/${locale} reduced motion`;
  const { context, page } = await openPage(browser, where, { viewport, reducedMotion: "reduce" });
  await page.goto(`${BASE_URL}/${locale}`, { waitUntil: "networkidle" });

  await checkStructure(page, where);
  await checkAllVisible(page, where, [...REVEALED, "[data-role]"]);
  await scrollThrough(page);
  await checkAllVisible(page, where, [...REVEALED, "[data-role]"]);
  await checkNoSidewaysScroll(page, where);
  await context.close();
};

/** Scrolls until the receipt is printed whole and on screen, and returns where it is. */
const printPaper = async (page) => {
  await page.evaluate(() => {
    const track = document.querySelector("#work");
    const phone = window.innerWidth < 768;
    const slot = document.querySelector(".receipt-slot").getBoundingClientRect();
    const top = phone ? slot.top + window.scrollY - 90 : track.offsetTop + (track.offsetHeight - window.innerHeight) * 0.96;
    window.scrollTo(0, top);
  });
  if (!(await settles(page, () => document.querySelector("#work").dataset.printed === "true"))) return null;
  return page.locator("[data-receipt]").boundingBox();
};

/**
 * The page's state cannot tell what reached the screen: Chrome may draw the paper
 * whole and still cut its end off, by as much as the nav covers at the top.
 */
const paperEndIsOnScreen = async (page) => {
  await page.evaluate(() => {
    const { bottom } = document.querySelector(".receipt-slot").getBoundingClientRect();
    // High enough for the nav to cover the canvas's top, which is what triggers it.
    window.scrollBy(0, bottom - window.innerHeight * 0.6);
  });
  const box = await page.locator("[data-receipt]").boundingBox();
  // Above the curled end, and below where the cut would be.
  const spot = { x: Math.round(box.x + 30), y: Math.round(box.y + box.height - 40) };
  // The sheet may still be swinging, but a cut never heals.
  for (const deadline = Date.now() + SETTLE_MS; Date.now() < deadline; ) {
    // The whole screen: asking for just a corner changes how Chrome draws it, and hides the cut.
    const png = (await page.screenshot()).toString("base64");
    const isPaper = await page.evaluate(
      async ({ png, x, y }) => {
        const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
        context.drawImage(image, 0, 0);
        return Math.min(...context.getImageData(x, y, 1, 1).data) > 200;
      },
      { png, ...spot },
    );
    if (isPaper) return true;
    await page.waitForTimeout(500);
  }
  return false;
};

const tornSheets = (count) => `(document.querySelector("#work").dataset.torn ?? "0") === "${count}"`;

/** A torn sheet can land over the screenshot, where the browser would rather drag the picture. */
const canGrabOverPicture = async (page) => {
  const picture = await page.locator(".pos-shot").boundingBox();
  for (let y = picture.y + picture.height - 6; y > picture.y; y -= 30) {
    for (let x = picture.x + picture.width - 10; x > picture.x + picture.width / 2; x -= 60) {
      await page.mouse.move(x, y);
      if (!(await page.evaluate(() => document.querySelector(".pos-stage").dataset.hand === "open"))) continue;
      await page.mouse.down();
      await page.mouse.move(x - 50, y - 50, { steps: 10 });
      const held = await page.evaluate(() => document.querySelector(".pos-stage").dataset.hand === "closed");
      await page.mouse.up();
      return held;
    }
  }
  return false;
};

/** Prints the paper receipt and tears it with the mouse, the keyboard and, on phones, a finger that must still be able to scroll. */
const checkPaper = async (browser, screen, viewport) => {
  const phone = screen === "phone";
  const where = `paper receipt, ${screen}`;
  const { context, page } = await openPage(browser, where, { viewport, hasTouch: phone, isMobile: phone });
  await withPaper(page);
  await page.goto(`${BASE_URL}/es`, { waitUntil: "networkidle" });
  // On screen but with nothing printed yet: a button here would do nothing.
  await page.evaluate(() => {
    const phone = window.innerWidth < 768;
    const { top } = document.querySelector(phone ? ".receipt-slot" : "#work").getBoundingClientRect();
    window.scrollBy(0, top - (phone ? window.innerHeight * 0.95 : 60));
  });
  const on = await settles(page, () => document.querySelector("#work").dataset.paper === "on");
  await page.waitForTimeout(500);
  if (on && (await page.locator("[data-receipt-tear]").isVisible())) report(where, "the tear button shows before there is paper to tear");
  const box = await printPaper(page);
  if (!box) {
    report(where, "it never got printed");
    await context.close();
    return;
  }

  if (phone) {
    if (!(await paperEndIsOnScreen(page))) report(where, "its end is cut off");
    await printPaper(page);
  }

  const x = box.x + box.width * 0.3;
  const y = box.y + box.height * 0.3;
  if (phone) {
    const touch = await context.newCDPSession(page);
    const send = (type, touchPoints) => touch.send("Input.dispatchTouchEvent", { type, touchPoints });
    const swipe = async (points) => {
      await send("touchStart", [{ x, y }]);
      for (const [dx, dy] of points) {
        await send("touchMove", [{ x: x + dx, y: y + dy }]);
        await page.waitForTimeout(16);
      }
      await send("touchEnd", []);
    };
    const steps = (count, at) => Array.from({ length: count }, (_, index) => at(index + 1));

    const before = await page.evaluate(() => window.scrollY);
    await swipe(steps(12, (step) => [0, step * -12]));
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => window.scrollY);
    if (after - before < 60) report(where, `swiping up over it scrolled ${after - before}px`);
    if (!(await page.evaluate(tornSheets(0)))) report(where, "scrolling over it tore it");

    await printPaper(page);
    await swipe([...steps(8, (step) => [step * 8, 0]), ...steps(16, (step) => [64 + step * 4, step * 20])]);
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 60, y - 40, { steps: 8 });
    if (!(await page.evaluate(tornSheets(0)))) report(where, "bending it tore it");
    // Down and to the left, to drop it over the screenshot.
    await page.mouse.move(x - 420, y + 200, { steps: 10 });
    await page.mouse.up();
  }
  if (!(await settles(page, tornSheets(1)))) report(where, "pulling did not tear it");
  if (!(await settles(page, () => document.querySelector("#work").dataset.printed === "true"))) report(where, "it did not print another one");
  if (!phone && !(await canGrabOverPicture(page))) report(where, "it cannot be grabbed where it covers the screenshot");

  await page.locator("[data-receipt-tear]").press("Enter");
  if (!(await settles(page, tornSheets(2)))) report(where, "the keyboard could not tear it");
  await checkNoSidewaysScroll(page, where);
  await context.close();
};

/** Whatever takes the paper away, the HTML receipt has to be back, with no button left that does nothing. */
const FAILURES = {
  "losing the graphics card while the paper is held": async (page, box) => {
    await page.mouse.move(box.x + 80, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + 180, { steps: 4 });
    await page.evaluate(() => document.querySelector(".paper-canvas").getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
  },
  "failing to print again after a resize": async (page) => {
    await page.evaluate(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        return type === "2d" ? null : original.call(this, type, ...rest);
      };
    });
    await page.setViewportSize({ width: 1300, height: 900 });
  },
};

const checkPaperFallback = async (browser, name, fail) => {
  const where = `paper receipt, ${name}`;
  const { context, page } = await openPage(browser, where, { viewport: SCREENS.desktop });
  await withPaper(page);
  await page.goto(`${BASE_URL}/es`, { waitUntil: "networkidle" });
  const box = await printPaper(page);
  if (box) {
    await fail(page, box);
    // Long enough for a frame left running to undo the cleanup.
    await page.waitForTimeout(1000);
    const left = await page.evaluate(() => ({
      paper: document.querySelector("#work").dataset.paper,
      printed: document.querySelector("#work").dataset.printed,
      canvas: document.querySelectorAll(".paper-canvas").length,
      button: !document.querySelector("[data-receipt-tear]").hidden,
      opacity: getComputedStyle(document.querySelector("[data-receipt]")).opacity,
    }));
    if (left.paper || left.printed || left.canvas || left.button || left.opacity !== "1") {
      report(where, `the HTML receipt did not come back clean: ${JSON.stringify(left)}`);
    }
  } else report(where, "it never got printed");
  await context.close();
};

const startServer = async () => {
  // Anything already answering here would be checked instead of this build.
  const occupied = await fetch(BASE_URL).then(
    () => true,
    () => false,
  );
  if (occupied) throw new Error(`port ${PORT} is already in use: stop that server, or set PORT`);

  const server = spawn("./node_modules/.bin/next", ["start", "-p", PORT], { stdio: "ignore" });
  let exited = false;
  server.on("exit", () => {
    exited = true;
  });
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (exited) throw new Error("the server exited on start: is the build missing? Run `npm run build` first");
    const up = await fetch(`${BASE_URL}/es`).then(
      (response) => response.ok,
      () => false,
    );
    if (up) return server;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  server.kill();
  throw new Error(`the server did not answer within ${STARTUP_MS / 1000}s`);
};

let server;
let browser;
try {
  server = await startServer();
  browser = await chromium.launch({ channel: "chrome", args: ["--enable-unsafe-swiftshader"] });
  for (const locale of LOCALES) {
    for (const [screen, viewport] of Object.entries(SCREENS)) {
      await checkWithMotion(browser, locale, screen, viewport);
    }
    await checkReducedMotion(browser, locale, SCREENS.desktop);
  }
  for (const [screen, viewport] of Object.entries(SCREENS)) await checkPaper(browser, screen, viewport);
  for (const [name, fail] of Object.entries(FAILURES)) await checkPaperFallback(browser, name, fail);
} catch (error) {
  report("browser check", error.message);
} finally {
  await browser?.close();
  server?.kill();
}

if (problems.length > 0) {
  // GitHub Actions turns these lines into annotations on the pull request.
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exit(1);
}
console.log(`Browser check passed: ${LOCALES.length} languages, ${Object.keys(SCREENS).length} screens, plus reduced motion and the paper receipt.`);
