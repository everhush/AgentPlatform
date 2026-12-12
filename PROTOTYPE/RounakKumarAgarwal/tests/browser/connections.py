# `npm run test:browser:connections`: browser checks for provider-owned platform identities (#3).
# Same setup as dashboard.py, plus WHATSAPP_API_URL / DISCORD_API_URL pointing the web server at
# the platform stand-ins in mock-llm.mjs. Screenshots go to docs/evidence/issue-3/.
import json, os, subprocess
from playwright.sync_api import sync_playwright, expect

OUT = os.environ.get("EVIDENCE_DIR", "docs/evidence/issue-3")
BASE = os.environ.get("BASE_URL", "http://localhost:8080")
os.makedirs(OUT, exist_ok=True)

# The test identities are removed before and after (identities are unique, and dashboard.py
# expects the demo bot to have no Discord connection).
CLEANUP = """
  delete from destinations where connection_id in (select id from connections where external_identity in ('1110001','3330003','900001'));
  delete from connections c where external_identity in ('1110001','3330003','900001')
    and not exists (select 1 from conversations v where v.connection_id = c.id);
"""
cleanup = lambda: subprocess.run(["psql", os.environ["DATABASE_URL"], "-qc", CLEANUP], check=True)
cleanup()

def shot(page, name):
    page.screenshot(path=f"{OUT}/{name}.png", full_page=True)
    print("shot", name)

def sign_in(ctx, email):
    page = ctx.new_page()
    page.goto(BASE)
    page.get_by_label("Email").fill(email)
    page.get_by_label("Password").fill("password-123")
    page.get_by_role("button", name="Sign in", exact=True).click()
    expect(page.get_by_text("Welcome,")).to_be_visible()
    return page

def bot_json(page, bot_id):
    return page.evaluate("async (id) => { const r = await fetch('/api/bots/' + id); return { status: r.status, text: await r.text() }; }", bot_id)

def fill_whatsapp(page, number, token, secret=None):
    if number is not None:
        page.get_by_label("Phone number id (Meta → WhatsApp → API Setup)").fill(number)
    page.get_by_label("Permanent access token").fill(token)
    if secret is not None:
        page.get_by_label("App secret", exact=False).fill(secret)

with sync_playwright() as p:
    browser = p.chromium.launch()
    new = lambda: browser.new_context(viewport={"width": 1280, "height": 900}, device_scale_factor=2)

    ctx = new()
    page = sign_in(ctx, "owner@example.test")
    page.get_by_role("link", name="Demo tenant").click()
    page.get_by_role("link", name="Front Desk").click()
    bot_id = page.url.rstrip("/").split("/")[-1]
    page.get_by_role("tab", name="Channels").click()
    expect(page.get_by_role("heading", name="Connect a platform identity")).to_be_visible()
    shot(page, "01-connections")

    # A token Meta doesn't accept: refused, nothing saved.
    fill_whatsapp(page, "1110001", "not-a-real-token", "secret-a")
    page.get_by_role("button", name="Verify and connect").click()
    expect(page.get_by_role("alert")).to_contain_text("Meta refused these credentials")
    expect(page.get_by_test_id("connection-1110001")).to_have_count(0)
    shot(page, "02-wrong-token-refused")

    # The real token: Meta confirms the number; the webhook link and verify token are shown.
    fill_whatsapp(page, "1110001", "wa-token-a", "secret-a")
    page.get_by_role("button", name="Verify and connect").click()
    row = page.get_by_test_id("connection-1110001")
    expect(row).to_contain_text("+1 555 0001")
    expect(row).to_contain_text("/eve/v1/whatsapp?connection=")
    expect(row).to_contain_text("encrypted, write-only")
    data = bot_json(page, bot_id)["text"]
    assert "wa-token-a" not in data and "secret-a" not in data
    shot(page, "03-whatsapp-number-connected")

    # A Discord bot: Discord confirms the application.
    page.get_by_role("tab", name="Discord").click()
    page.get_by_label("Bot token (Discord Developer Portal → Bot)").fill("discord-token-one-0123456789")
    page.get_by_role("button", name="Verify and connect").click()
    expect(page.get_by_test_id("connection-900001")).to_contain_text("Test Bot One")
    shot(page, "04-discord-bot-connected")

    # Rotate: same number, new token (the app secret is kept).
    row.get_by_role("button", name="Rotate").click()
    expect(page.get_by_role("heading", name="Rotate credentials of 1110001")).to_be_visible()
    fill_whatsapp(page, None, "wa-token-a2")
    page.get_by_role("button", name="Verify and rotate").click()
    expect(page.get_by_role("heading", name="Connect a platform identity")).to_be_visible()
    shot(page, "05-rotated")

    # Replace: another number takes over; the old one is marked replaced and keeps its history.
    page.get_by_test_id("connection-1110001").get_by_role("button", name="Replace").click()
    fill_whatsapp(page, "3330003", "wa-token-c", "secret-c")
    page.get_by_role("button", name="Verify and replace").click()
    expect(page.get_by_test_id("connection-1110001")).to_contain_text("replaced")
    expect(page.get_by_test_id("connection-3330003")).to_contain_text("active")
    expect(page.get_by_test_id("connection-1110001").get_by_role("button", name="Reactivate")).to_have_count(0)
    shot(page, "06-replaced")
    ctx.close()

    # A member sees connections read-only, without the webhook verify token, and the API refuses changes.
    mctx = new()
    mpage = sign_in(mctx, "member@example.test")
    mpage.goto(f"{BASE}/b/{bot_id}")
    mpage.get_by_role("tab", name="Channels").click()
    expect(mpage.get_by_test_id("connection-3330003")).to_be_visible()
    expect(mpage.get_by_role("heading", name="Connect a platform identity")).to_have_count(0)
    member_view = json.loads(bot_json(mpage, bot_id)["text"])
    assert all(c["webhookVerifyToken"] is None for c in member_view["connections"])
    status = mpage.evaluate("async (id) => (await fetch('/api/bots/' + id + '/connections', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ platform: 'discord', botToken: 'discord-token-two-0123456789' }) })).status", bot_id)
    assert status == 403, status
    shot(mpage, "07-member-read-only")
    mctx.close()
    browser.close()

cleanup()
print("connection browser checks: PASS")
