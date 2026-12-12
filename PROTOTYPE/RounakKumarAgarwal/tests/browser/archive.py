# `npm run test:browser:archive`: duplicate tenant/bot names are refused, and a bot can be archived
# and restored from the dashboard. Same setup as dashboard.py. Screenshots go to docs/evidence/archive/.
import os, time
from playwright.sync_api import sync_playwright, expect

OUT = os.environ.get("EVIDENCE_DIR", "docs/evidence/archive")
BASE = os.environ.get("BASE_URL", "http://localhost:8080")
os.makedirs(OUT, exist_ok=True)
BOT = f"Temp bot {int(time.time())}"

def shot(page, name):
    page.screenshot(path=f"{OUT}/{name}.png", full_page=True)
    print("shot", name)

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2).new_page()
    page.goto(BASE)
    page.get_by_label("Email").fill("owner@example.test")
    page.get_by_label("Password").fill("password-123")
    page.get_by_role("button", name="Sign in", exact=True).click()
    expect(page.get_by_text("Welcome,")).to_be_visible()

    # Registering a second tenant with a name you already belong to is refused.
    page.get_by_placeholder("Organization name").fill("demo TENANT")
    page.get_by_role("button", name="Register").click()
    expect(page.get_by_role("alert")).to_contain_text("already belong to a tenant named")
    shot(page, "01-duplicate-tenant-refused")

    # A second bot with an existing name is refused.
    page.get_by_role("link", name="Demo tenant").click()
    page.get_by_label("New bot name").fill("front desk")
    page.get_by_role("button", name="Create bot").click()
    expect(page.get_by_role("alert")).to_contain_text("already has a bot named")
    shot(page, "02-duplicate-bot-refused")

    # Archive a bot: two clicks, then it answers nobody and leaves the list.
    page.get_by_label("New bot name").fill(BOT)
    page.get_by_role("button", name="Create bot").click()
    expect(page.get_by_role("heading", name=BOT)).to_be_visible()
    page.get_by_role("tab", name="Settings").click()
    page.get_by_role("button", name="Archive bot").click()
    page.get_by_role("button", name="Click again to archive").click()
    expect(page.get_by_test_id("archived-banner")).to_be_visible()
    shot(page, "03-bot-archived")

    page.get_by_role("link", name="Demo tenant").click()
    expect(page.locator(".card-title", has_text=BOT)).to_have_count(0)
    page.get_by_test_id("archived-bots").locator("summary").click()
    expect(page.get_by_test_id("archived-bots")).to_contain_text(BOT)
    shot(page, "04-archived-list")

    # Restore it.
    page.get_by_test_id("archived-bots").get_by_role("link", name=BOT).click()
    page.get_by_role("button", name="Restore bot").click()
    expect(page.get_by_test_id("archived-banner")).to_have_count(0)
    page.get_by_role("link", name="Demo tenant").click()
    expect(page.locator(".card-title", has_text=BOT)).to_have_count(1)
    shot(page, "05-restored")

    # Leave the test bot archived so repeated runs don't clutter the demo tenant.
    page.locator(".card-title", has_text=BOT).click()
    page.get_by_role("tab", name="Settings").click()
    page.get_by_role("button", name="Archive bot").click()
    page.get_by_role("button", name="Click again to archive").click()
    expect(page.get_by_test_id("archived-banner")).to_be_visible()
    browser.close()

print("archive browser checks: PASS")
