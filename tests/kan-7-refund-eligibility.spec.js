import { test, expect } from '@playwright/test';

// KAN-7: "As a user, I want to check if my booking is eligible for a refund"
// Base URL comes from playwright.config.ts (use.baseURL), so all paths are relative.
//
// Test data strategy:
// - A throwaway user is registered via the API once per worker. The shared course
//   account cannot be used here: other specs (and other students) press "Clear all
//   bookings" on it, which deletes our bookings mid-test (seen in CI on PR #2).
// - TC-01/02/03/06/07/08 make a real 1-ticket booking, open it directly by id, and
//   cancel it in afterEach so seats are restored.
// - TC-04/05 (2 and 10 tickets) mock GET /api/bookings/:id. Refund eligibility is
//   computed client-side from `quantity`, so a mocked booking exercises the same UI
//   without consuming seats.

const API_URL       = 'https://api.eventhub.rahulshettyacademy.com/api';
const USER_PASSWORD = 'Refund#Test1';
// Set in beforeAll: { email, password } of the throwaway user for this worker.
let testUser = null;
// A static (seeded) event with plenty of seats.
const EVENT_TITLE   = 'Hollywood Monsoon Night — Los Angeles';
// Booking ref = first letter of the event title (uppercase) + '-' + random suffix.
const BOOKING_REF_PATTERN = /^H-[A-Z0-9]{6,8}$/;

const LINK_LABEL        = 'Check eligibility for refund?';
const CHECKING_TEXT     = 'Checking your refund eligibility…';
const ELIGIBLE_PREFIX   = 'Eligible for refund.';
const ELIGIBLE_TEXT     = 'Eligible for refund. Single-ticket bookings qualify for a full refund.';
const INELIGIBLE_PREFIX = 'Not eligible for refund.';
const ineligibleText    = (n) => `Not eligible for refund. Group bookings (${n} tickets) are non-refundable.`;

// The check is a fixed 4 s; allow generous headroom so the wait is not flaky.
const RESULT_TIMEOUT = 8_000;

// Id used for mocked bookings; high enough not to collide with real ones.
const MOCK_BOOKING_ID = 990_001;

// Real booking created by the current test, cancelled in afterEach.
let createdBooking = null;

// ── Helpers ────────────────────────────────────────────────────────────────────

async function login(page) {
  await page.goto('/login');
  await page.getByPlaceholder('you@email.com').fill(testUser.email);
  await page.getByLabel('Password').fill(testUser.password);
  await page.locator('#login-btn').click();
  await expect(page.getByRole('link', { name: /Browse Events/i }).first()).toBeVisible();
}

/**
 * Books EVENT_TITLE with 1 ticket and returns { id, ref, apiBase } from the API response.
 * Precondition: user is logged in.
 */
async function bookEvent(page) {
  await page.goto(`/events?search=${encodeURIComponent(EVENT_TITLE)}`);
  const eventCard = page.getByTestId('event-card').filter({ hasText: EVENT_TITLE }).first();
  await expect(eventCard).toBeVisible();
  await eventCard.getByTestId('book-now-btn').click();
  await expect(page).toHaveURL(/\/events\/\d+/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_TITLE);
  await expect(page.locator('#ticket-count')).toHaveText('1');

  await page.getByLabel('Full Name').fill('Refund Tester');
  await page.getByTestId('customer-email').fill('refund.tester@example.com');
  await page.getByPlaceholder('+91 98765 43210').fill('9876543210');

  // Capture the created booking from the API response
  const responsePromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && /\/api\/bookings$/.test(new URL(res.url()).pathname),
  );
  await page.getByRole('button', { name: 'Confirm Booking' }).click();
  const response = await responsePromise;
  expect(response.ok()).toBeTruthy();
  const { data } = await response.json();

  const booking = {
    id:      data.id,
    ref:     data.bookingRef,
    apiBase: response.url().replace(/\/bookings$/, ''),
  };
  createdBooking = booking;

  // The confirmation shows the same ref, and it follows the ref format rule
  await expect(page.locator('.booking-ref').first()).toHaveText(booking.ref);
  expect(booking.ref).toMatch(BOOKING_REF_PATTERN);
  console.log(`Booked 1 ticket for "${EVENT_TITLE}". Id: ${booking.id}, ref: ${booking.ref}`);
  return booking;
}

/** Opens the booking detail page directly by id and checks it is the expected booking. */
async function openBookingDetail(page, id, ref) {
  await page.goto(`/bookings/${id}`);
  await expect(page).toHaveURL(new RegExp(`/bookings/${id}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_TITLE);
  await expect(page.getByText(ref, { exact: true }).first()).toBeVisible();
}

/** Login -> book 1 real ticket -> open that booking's detail page. */
async function setupRealBookingDetail(page) {
  await login(page);
  const { id, ref } = await bookEvent(page);
  await openBookingDetail(page, id, ref);
}

/** Login -> mock a booking with `quantity` tickets -> open its detail page. */
async function setupMockedBookingDetail(page, quantity) {
  await login(page);

  const ref = `H-MOCK${String(quantity).padStart(2, '0')}`;
  const mockBooking = {
    id:            MOCK_BOOKING_ID,
    bookingRef:    ref,
    status:        'confirmed',
    quantity,
    totalPrice:    quantity * 50,
    customerName:  'Refund Tester',
    customerEmail: 'refund.tester@example.com',
    customerPhone: '9876543210',
    createdAt:     new Date().toISOString(),
    event: {
      title:     EVENT_TITLE,
      category:  'Concert',
      eventDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      venue:     'Mock Venue',
      city:      'Los Angeles',
      price:     '50',
    },
  };
  await page.route(`**/api/bookings/${MOCK_BOOKING_ID}`, (route) =>
    route.fulfill({ json: { success: true, data: mockBooking } }),
  );

  await openBookingDetail(page, MOCK_BOOKING_ID, ref);
}

function refundLocators(page) {
  return {
    link:    page.getByTestId('check-refund-btn'),
    spinner: page.getByTestId('refund-spinner'),
    result:  page.getByTestId('refund-result'),
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

test.describe('KAN-7 Refund eligibility check on booking detail page', () => {
  // Each test logs in and books against the hosted site (~13 s on average).
  test.describe.configure({ timeout: 60_000 });

  // Register an isolated user so no one else can clear this user's bookings.
  test.beforeAll(async ({ request }) => {
    const email = `kan7-refund-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
    const res = await request.post(`${API_URL}/auth/register`, {
      data: { email, password: USER_PASSWORD },
    });
    expect(res.ok(), `Register ${email} -> HTTP ${res.status()}`).toBeTruthy();
    testUser = { email, password: USER_PASSWORD };
    console.log(`Registered test user ${email}`);
  });

  test.beforeEach(() => {
    createdBooking = null;
  });

  // Cancel the real booking the test created, so the user stays under the
  // 9-booking limit and the event's seats are restored.
  test.afterEach(async ({ page }) => {
    if (!createdBooking) return;
    const { id, ref, apiBase } = createdBooking;
    const token = await page.evaluate(() => localStorage.getItem('eventhub_token')).catch(() => null);
    if (!token) {
      console.warn(`Cleanup skipped for ${ref}: no auth token in the page`);
      return;
    }
    const res = await page.request.delete(`${apiBase}/bookings/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    console.log(`Cleanup: cancel booking ${ref} (id ${id}) -> HTTP ${res.status()}`);
    if (!res.ok() && res.status() !== 404) {
      console.warn(`Cleanup FAILED for ${ref}: HTTP ${res.status()} - booking may be left behind`);
    }
  });

  test('KAN-8 TC-01: Refund eligibility link is shown on booking detail page', async ({ page }) => {
    // -- Step 1: Login, book 1 ticket, open booking detail --
    await setupRealBookingDetail(page);
    const { link, spinner, result } = refundLocators(page);

    // -- Step 2: Link labelled exactly "Check eligibility for refund?" is visible --
    await expect(link).toBeVisible();
    await expect(link).toHaveText(LINK_LABEL);
    await expect(page.getByRole('button', { name: LINK_LABEL, exact: true })).toBeVisible();

    // -- Step 3: No spinner and no refund result --
    await expect(spinner).toHaveCount(0);
    await expect(page.getByText(CHECKING_TEXT)).toHaveCount(0);
    await expect(result).toHaveCount(0);
  });

  test('KAN-9 TC-02: Clicking the link shows the spinner and "Checking your refund eligibility…" text', async ({ page }) => {
    // -- Step 1: Login, book 1 ticket, open booking detail --
    await setupRealBookingDetail(page);
    const { link, spinner, result } = refundLocators(page);

    // -- Step 2: Click the link --
    await link.click();

    // -- Step 3: Immediately, the link is replaced by the spinner with its text --
    await expect(spinner).toBeVisible();
    await expect(spinner.getByRole('status')).toBeVisible();
    await expect(spinner).toHaveText(CHECKING_TEXT);
    await expect(link).toHaveCount(0);

    // -- Step 4: No refund result yet --
    await expect(result).toHaveCount(0);
  });

  test('KAN-10 TC-03: Booking with 1 ticket is eligible for refund', async ({ page }) => {
    // -- Step 1: Login, book 1 ticket, open booking detail --
    await setupRealBookingDetail(page);
    const { link, result } = refundLocators(page);

    // -- Step 2: Click the link and wait for the result (~4 s) --
    await link.click();
    await expect(result).toBeVisible({ timeout: RESULT_TIMEOUT });

    // -- Step 3: Exact message, with the prefix in bold --
    await expect(result).toHaveText(ELIGIBLE_TEXT);
    const prefix = result.getByText(ELIGIBLE_PREFIX, { exact: true });
    await expect(prefix).toBeVisible();
    await expect(prefix).toHaveCSS('font-weight', '700');
  });

  test('KAN-11 TC-04: Booking with 2 tickets is not eligible for refund', async ({ page }) => {
    // -- Step 1: Login, open a mocked 2-ticket booking --
    await setupMockedBookingDetail(page, 2);
    const { link, result } = refundLocators(page);

    // -- Step 2: Click the link and wait for the result (~4 s) --
    await link.click();
    await expect(result).toBeVisible({ timeout: RESULT_TIMEOUT });

    // -- Step 3: Exact message, with the prefix in bold --
    await expect(result).toHaveText(ineligibleText(2));
    const prefix = result.getByText(INELIGIBLE_PREFIX, { exact: true });
    await expect(prefix).toBeVisible();
    await expect(prefix).toHaveCSS('font-weight', '700');
  });

  test('KAN-12 TC-05: Booking with 10 tickets shows the correct ticket count in the message', async ({ page }) => {
    // -- Step 1: Login, open a mocked 10-ticket booking (max per booking) --
    await setupMockedBookingDetail(page, 10);
    const { link, result } = refundLocators(page);

    // -- Step 2: Click the link and wait for the result (~4 s) --
    await link.click();
    await expect(result).toBeVisible({ timeout: RESULT_TIMEOUT });

    // -- Step 3: Exact message with N = 10, prefix in bold --
    await expect(result).toHaveText(ineligibleText(10));
    const prefix = result.getByText(INELIGIBLE_PREFIX, { exact: true });
    await expect(prefix).toBeVisible();
    await expect(prefix).toHaveCSS('font-weight', '700');
  });

  test('KAN-13 TC-06: Result replaces the spinner after 4 seconds', async ({ page }) => {
    // -- Step 1: Login, book 1 ticket, open booking detail --
    await setupRealBookingDetail(page);
    const { link, spinner, result } = refundLocators(page);

    // -- Step 2: Click the link; spinner shows right away --
    const clickedAt = Date.now();
    await link.click();
    await expect(spinner).toBeVisible();
    await expect(spinner).toHaveText(CHECKING_TEXT);
    await expect(result).toHaveCount(0);

    // -- Step 3: Result appears after about 4 s --
    await expect(result).toBeVisible({ timeout: RESULT_TIMEOUT });
    const elapsedMs = Date.now() - clickedAt;
    console.log(`Refund result appeared ${elapsedMs} ms after click`);
    // Lower bound: the spinner was not replaced early.
    // Upper bound: not much later than 4 s. On a slow CI runner this bound is the
    // most timing-sensitive assertion in the file; raise it if it proves flaky.
    expect(elapsedMs).toBeGreaterThanOrEqual(3_500);
    expect(elapsedMs).toBeLessThan(7_000);

    // -- Step 4: Spinner and its text are gone; result is shown in their place --
    await expect(spinner).toHaveCount(0);
    await expect(page.getByText(CHECKING_TEXT)).toHaveCount(0);
    await expect(result).toHaveText(ELIGIBLE_TEXT);
  });

  test('KAN-14 TC-07: Link is not shown again after the result appears', async ({ page }) => {
    // -- Step 1: Login, book 1 ticket, open booking detail --
    await setupRealBookingDetail(page);
    const { link, result } = refundLocators(page);

    // -- Step 2: Click the link and wait for the result --
    await link.click();
    await expect(result).toBeVisible({ timeout: RESULT_TIMEOUT });

    // -- Step 3: Link is not visible --
    await expect(link).toHaveCount(0);
    await expect(page.getByRole('button', { name: LINK_LABEL })).toHaveCount(0);
  });

  test('KAN-15 TC-08: Reloading the page resets the check to its initial state', async ({ page }) => {
    // -- Step 1: Login, book 1 ticket, open booking detail --
    await setupRealBookingDetail(page);
    const { link, spinner, result } = refundLocators(page);

    // -- Step 2: Click the link and wait for the result --
    await link.click();
    await expect(result).toBeVisible({ timeout: RESULT_TIMEOUT });

    // -- Step 3: Reload the page --
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(EVENT_TITLE);

    // -- Step 4: Back to initial state: link visible, no result, no spinner --
    await expect(link).toBeVisible();
    await expect(link).toHaveText(LINK_LABEL);
    await expect(result).toHaveCount(0);
    await expect(spinner).toHaveCount(0);
  });

});
