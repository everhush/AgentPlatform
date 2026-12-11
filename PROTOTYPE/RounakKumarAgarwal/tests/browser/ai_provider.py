# `npm run test:browser:ai-provider`: browser checks for the per-bot AI provider (issue #17).
# Same setup as dashboard.py (seeded accounts, mock model on :4010). Screenshots go to
# docs/evidence/issue-17/. When the EVE server is running, it also checks that a web chat turn
# really goes to the bot's own endpoint, model and key.
import json, os, urllib.request
from playwright.sync_api import sync_playwright, expect

OUT = os.environ.get("EVIDENCE_DIR", "docs/evidence/issue-17")
BASE = os.environ.get("BASE_URL", "http://localhost:8080")
MOCK = os.environ.get("MOCK_LLM_URL", "http://localhost:4010")
EVE = os.environ.get("EVE_URL", "http://localhost:3000")
KEY = "demo-key-123"
os.makedirs(OUT, exist_ok=True)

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

def api(page, method, path):
    return page.evaluate("""async ([m, p]) => { const r = await fetch('/api' + p, { method: m }); return { status: r.status, text: await r.text() }; }""", [method, path])

def last_model_request():
    with urllib.request.urlopen(f"{MOCK}/__last") as r:
        return json.load(r)

def eve_running():
    try:
        urllib.request.urlopen(urllib.request.Request(f"{EVE}/eve/v1/web", method="POST", data=b"{}"), timeout=3)
    except urllib.error.HTTPError:
        return True  # it answered (with an error for an empty request): the server is up
    except Exception:
        return False
    return True

with sync_playwright() as p:
    browser = p.chromium.launch()
    new = lambda: browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2)

    ctx = new()
    page = sign_in(ctx, "owner@example.test")
    page.get_by_role("link", name="Demo tenant").click()
    page.get_by_role("link", name="Front Desk").click()
    bot_id = page.url.rstrip("/").split("/")[-1]
    api(page, "DELETE", f"/bots/{bot_id}/ai-provider")  # start from the shared default

    # 1. No override: the bot uses the deployment's shared configuration.
    page.get_by_role("tab", name="AI provider").click()
    expect(page.get_by_test_id("ai-provider-status")).to_contain_text("Shared configuration")
    shot(page, "01-shared-default")

    # 2. A key the endpoint rejects: nothing is saved.
    page.get_by_label("Base URL (OpenAI-compatible)").fill(f"{MOCK}/custom/v1")
    page.get_by_label("Model (if the endpoint needs one)").fill("bot-model")
    page.get_by_label("API key (if the endpoint needs one)").fill("bad-key")
    page.get_by_role("button", name="Test and save").click()
    expect(page.get_by_role("alert")).to_contain_text("HTTP 401")
    assert json.loads(api(page, "GET", f"/bots/{bot_id}/ai-provider")["text"])["provider"] is None
    shot(page, "02-rejected-key-not-saved")

    # 3. A working endpoint and key: tested, saved, key masked and never returned.
    page.get_by_label("API key (if the endpoint needs one)").fill(KEY)
    page.get_by_role("button", name="Test and save").click()
    expect(page.get_by_text("this bot now uses it")).to_be_visible()
    expect(page.get_by_test_id("ai-provider-status")).to_contain_text("Custom endpoint")
    got = api(page, "GET", f"/bots/{bot_id}/ai-provider")
    assert got["status"] == 200 and KEY not in got["text"] and '"hasApiKey":true' in got["text"], got
    assert last_model_request()["auth"] == f"Bearer {KEY}"  # the test request used the key
    shot(page, "03-custom-endpoint-saved")

    # 4. With EVE running: a web chat turn is answered through the bot's own endpoint.
    if eve_running():
        page.get_by_role("tab", name="Chat").click()
        page.get_by_role("button", name="New chat").click()
        page.get_by_label("Message").fill("Which model answers me?")
        page.get_by_role("button", name="Send").click()
        expect(page.get_by_text("Mock reply to:").last).to_be_visible(timeout=60000)
        seen = last_model_request()
        assert seen["path"] == "/custom/v1/chat/completions" and seen["model"] == "bot-model" and seen["auth"] == f"Bearer {KEY}", seen
        shot(page, "04-chat-answered-by-custom-endpoint")
    else:
        print("skip 04: EVE server not running")

    # 5. A member: no AI provider tab, and the API refuses.
    mctx = new()
    mpage = sign_in(mctx, "member@example.test")
    mpage.goto(f"{BASE}/b/{bot_id}")
    expect(mpage.get_by_role("tab", name="Settings")).to_be_visible()
    expect(mpage.get_by_role("tab", name="AI provider")).to_have_count(0)
    for method in ("GET", "PUT", "DELETE"):
        assert api(mpage, method, f"/bots/{bot_id}/ai-provider")["status"] == 403
    shot(mpage, "05-member-cannot-see-or-change")
    mctx.close()

    # 6. Back to the shared configuration.
    page.get_by_role("tab", name="AI provider").click()
    page.get_by_role("button", name="Use shared configuration").click()
    expect(page.get_by_text("uses the shared configuration again")).to_be_visible()
    expect(page.get_by_test_id("ai-provider-status")).to_contain_text("Shared configuration")
    shot(page, "06-back-to-shared")
    ctx.close()
    browser.close()

print("ai provider browser checks: PASS")
