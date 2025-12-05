// routes/deviceRoutes.js
const express = require("express");
const router = express.Router();
const fs = require("fs");
const path = require("path");

module.exports = function (app) {

  const {
    dbQuery,
    getApiKeyRow,
    getDeviceById,
    startInstance,
    clients,
    QR_WAIT_MS,
  } = app;

  /* ---------------- CREATE DEVICE ---------------- */
  router.post('/create-device', async (req, res) => {
    const { api_key, external_user_id = '', device_label = '' } = req.body || {};

    if (!api_key) return res.json({ status: 0, msg: "api_key required" });

    try {
      const api = await getApiKeyRow(api_key);
      if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

      const tenantId = api.tenant_id;

      const limits = await dbQuery(
        "SELECT p.device_limit FROM tenants t JOIN packages p ON p.id=t.package_id WHERE t.id=?",
        [tenantId]
      );

      const limit = limits[0]?.device_limit || 1;

      const count = await dbQuery(
        "SELECT COUNT(*) AS c FROM devices WHERE tenant_id=? AND deleted_at IS NULL",
        [tenantId]
      );

      if (count[0].c >= limit) {
        return res.json({ status: 0, msg: "DEVICE_LIMIT_EXCEEDED" });
      }

      const clientId = "tenant" + tenantId + "_" + Date.now();

      const insert = await dbQuery(
        "INSERT INTO devices (tenant_id, external_user_id, device_label, client_id, status, created_at) VALUES (?, ?, ?, ?, 'pending', NOW())",
        [tenantId, external_user_id, device_label, clientId]
      );

      const device = await getDeviceById(insert.insertId);

      res.json({ status: 1, msg: "device_created", device });

    } catch (err) {
      res.json({ status: 0, msg: String(err) });
    }
  });

  /* ---------------- START DEVICE + QR ---------------- */
  router.post('/start-device', async (req, res) => {
    const { api_key, client_id, device_id } = req.body || {};

    if (!api_key || !client_id || !device_id)
      return res.json({ status: 0, msg: "Missing fields" });

    try {
      const api = await getApiKeyRow(api_key);
      if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

      const dev = await getDeviceById(device_id);
      if (!dev) return res.json({ status: 0, msg: "Device not found" });

      if (dev.tenant_id !== api.tenant_id)
        return res.json({ status: 0, msg: "Unauthorized" });

      if (dev.status === "connected") {
        return res.json({ status: 1, msg: "Already connected", qr: "", device: dev });
      }

      if (!clients[client_id]) clients[client_id] = { qrListeners: [] };
      clients[client_id].qrListeners.push(() => {});

      await startInstance(client_id, device_id);

      let qrData = "";
      const now = Date.now();

      while (Date.now() - now < QR_WAIT_MS) {
        const row = await getDeviceById(device_id);
        if (row?.qr) { qrData = row.qr; break; }
        if (row?.status === "connected") break;
        await new Promise(r => setTimeout(r, 300));
      }

      const updated = await getDeviceById(device_id);

      res.json({ status: 1, msg: "started", qr: qrData, device: updated });

    } catch (err) {
      res.json({ status: 0, msg: String(err) });
    }
  });

/* ---------------- helper: short sleep ---------------- */
function sleep(ms = 500) {
  return new Promise(r => setTimeout(r, ms));
}

/* ---------------- LOGOUT DEVICE (FINAL, UI-FIRST, ROBUST) ---------------- */
router.post("/logout-device", async (req, res) => {
    const { api_key, client_id, device_id } = req.body || {};

    if (!api_key || !client_id || !device_id)
        return res.json({ status: 0, msg: "Missing fields" });

    try {
        const api = await getApiKeyRow(api_key);
        if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

        const dev = await getDeviceById(device_id);
        if (!dev) return res.json({ status: 0, msg: "Device not found" });

        const runtime = clients[client_id];
        const client = runtime?.client;

        if (!client) {
            // nothing to do, ensure db updated and folder removed
            try {
                await dbQuery("UPDATE devices SET status='disconnected', qr='' WHERE id=?", [device_id]);
            } catch (e) {}
            // attempt folder cleanup anyway
            try {
                const base = path.join(process.cwd(), ".wwebjs_auth");
                const folder = path.join(base, `session-${client_id}`);
                if (fs.existsSync(folder)) fs.rmSync(folder, { recursive: true, force: true });
            } catch (e) {}
            delete clients[client_id];
            return res.json({ status: 1, msg: "No runtime found; cleaned DB & session folder if present" });
        }

        // helper sleep
        const sleep = ms => new Promise(r => setTimeout(r, ms));

        // 1) Ensure we have an attached puppeteer page
        let page = client.pupPage;
        if (!page) {
            try {
                page = await client.getPage(); // best-effort
                clients[client_id].client.pupPage = page;
                console.log(`[LOGOUT] page attached via getPage() for ${client_id}`);
            } catch (e) {
                console.log(`[LOGOUT] getPage() failed for ${client_id}:`, e?.message);
            }
        }

        // 2) Try UI-based logout (most reliable). Use multiple selector strategies and retries.
        let uiLogoutDone = false;
        if (page) {
            try {
                console.log(`[LOGOUT] Attempting UI logout for ${client_id}`);

                // wait for main app to be present
                await page.waitForSelector('div[role="button"]', { timeout: 5000 }).catch(()=>{});

                // Try to open menu (three different approaches)
                const menuTries = [
                    "span[data-icon='menu']",
                    "div[title='Menu']",
                    "button[aria-label='Menu']"
                ];

                for (const sel of menuTries) {
                    try {
                        const btn = await page.$(sel);
                        if (btn) {
                            await btn.click();
                            await sleep(350);
                            break;
                        }
                    } catch {}
                }

                // Wait briefly for menu items to render
                await sleep(400);

                // click "Log out" / "Log out" text (case-insensitive) - best-effort
                const clicked = await page.evaluate(() => {
                    try {
                        // find buttons/rows that contain "log out" text
                        const candidates = Array.from(document.querySelectorAll("div[role='button'], span"));
                        const node = candidates.find(n => n.innerText && /log out|log out/i.test(n.innerText));
                        if (node) {
                            node.click();
                            return true;
                        }
                        // alternate: look for list items
                        const lis = Array.from(document.querySelectorAll("li, div"));
                        const alt = lis.find(n => n.innerText && /log out|log out/i.test(n.innerText));
                        if (alt) { alt.click(); return true; }
                    } catch (e) {}
                    return false;
                });

                await sleep(350);

                if (clicked) {
                    // try to confirm logout dialog (buttons often with role=button)
                    await page.evaluate(() => {
                        try {
                            const buttons = Array.from(document.querySelectorAll("div[role='button'], button"));
                            const ok = buttons.find(b => b.innerText && /log out|yes|ok|logout/i.test(b.innerText));
                            if (ok) ok.click();
                        } catch (e) {}
                    });
                    uiLogoutDone = true;
                    console.log(`[LOGOUT] UI logout clicked for ${client_id}`);
                } else {
                    console.log(`[LOGOUT] UI logout element not found for ${client_id}`);
                }

            } catch (e) {
                console.log(`[LOGOUT] UI logout attempt failed for ${client_id}:`, e?.message);
            }
        } else {
            console.log(`[LOGOUT] No page to perform UI logout for ${client_id}`);
        }

        // small pause to let UI propagate
        await sleep(700);

        // 3) Fallback: call client.logout() (server-side request)
        try {
            console.log(`[LOGOUT] Calling client.logout() for ${client_id}`);
            await client.logout();
        } catch (e) {
            console.log(`[LOGOUT] client.logout() error for ${client_id}:`, e?.message);
        }

        // 4) Extra: try clearing storages (best-effort). Some evals may fail if page closed.
        try {
            const pageRef = client.pupPage || page;
            if (pageRef) {
                await pageRef.evaluate(async () => {
                    try { localStorage.clear(); } catch(e) {}
                    try { sessionStorage.clear(); } catch(e) {}
                    try {
                        if (indexedDB && indexedDB.databases) {
                            const dbs = await indexedDB.databases();
                            dbs.forEach(d => { try { indexedDB.deleteDatabase(d.name); } catch(e) {} });
                        }
                    } catch(e) {}
                }).catch(e => { throw e; });
                console.log(`[LOGOUT] Storage clear attempted for ${client_id}`);
            }
        } catch (e) {
            console.log(`[LOGOUT] Storage clear failed (page likely closed):`, e?.message);
        }

        // 5) small wait to let server process unlink
        await sleep(800);

        // 6) Destroy client and remove from runtime
        try { await client.destroy(); } catch (e) { console.log(`[LOGOUT] destroy error:`, e?.message); }
        delete clients[client_id];

        // 7) Delete LocalAuth folder (try exact name, fallback to contains)
        try {
            const base = path.join(process.cwd(), ".wwebjs_auth");
            const folder = path.join(base, `session-${client_id}`);
            if (fs.existsSync(folder)) {
                fs.rmSync(folder, { recursive: true, force: true });
                console.log(`[LOGOUT] Removed folder ${folder}`);
            } else if (fs.existsSync(base)) {
                for (const dir of fs.readdirSync(base)) {
                    if (dir && dir.includes(client_id)) {
                        fs.rmSync(path.join(base, dir), { recursive: true, force: true });
                        console.log(`[LOGOUT] Removed matching folder ${dir}`);
                    }
                }
            }
        } catch (e) {
            console.log(`[LOGOUT] LocalAuth folder cleanup error:`, e?.message);
        }

        // 8) Update DB
        try {
            await dbQuery("UPDATE devices SET status='disconnected', qr='' WHERE id=?", [device_id]);
        } catch (e) {
            console.log(`[LOGOUT] DB update failed:`, e?.message);
        }

        return res.json({ status: 1, msg: "Device logged out & unlink attempted (ui-first)" });

    } catch (err) {
        console.log("[LOGOUT] Uncaught error:", err?.message);
        return res.json({ status: 0, msg: String(err) });
    }
});


/* ---------------- DELETE DEVICE (FINAL FIXED) ---------------- */
router.post('/delete-device', async (req, res) => {
    const { api_key, device_id } = req.body || {};

    if (!api_key || !device_id)
        return res.json({ status: 0, msg: "Missing fields" });

    try {
        const api = await getApiKeyRow(api_key);
        if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

        const dev = await getDeviceById(device_id);
        if (!dev) return res.json({ status: 0, msg: "Device not found" });

        const clientId = dev.client_id;
        const runtime = clients[clientId];

        if (runtime?.client) {
            // Ensure ready & initialize if needed
            if (!runtime.ready && typeof runtime.client.initialize === 'function') {
                try { await runtime.client.initialize(); } catch (e) { /* ignore */ }
                await sleep(500);
            }

            try { await runtime.client.logout(); } catch (e) { /* ignore */ }

            try {
                const page = runtime.client.pupPage;
                if (page) {
                    await page.evaluate(() => {
                        try { localStorage.clear(); } catch(e) {}
                        try { sessionStorage.clear(); } catch(e) {}
                    });
                }
            } catch (e) { /* ignore */ }

            await sleep(700);

            try { await runtime.client.destroy(); } catch (e) { /* ignore */ }
        }

        delete clients[clientId];

        // Delete LocalAuth folder
        try {
            const base = path.join(process.cwd(), ".wwebjs_auth");
            const sessionFolder = path.join(base, `session-${clientId}`);
            if (fs.existsSync(sessionFolder)) {
                fs.rmSync(sessionFolder, { recursive: true, force: true });
            } else {
                if (fs.existsSync(base)) {
                    for (const dir of fs.readdirSync(base)) {
                        if (dir && dir.includes(clientId)) {
                            fs.rmSync(path.join(base, dir), { recursive: true, force: true });
                        }
                    }
                }
            }
        } catch (e) {
            // ignore
        }

        // Mark as deleted in DB
        await dbQuery(
            "UPDATE devices SET deleted_at=NOW(), status='disconnected', qr='' WHERE id=?",
            [device_id]
        );

        return res.json({ status: 1, msg: "Device deleted and unlinked" });

    } catch (err) {
        return res.json({ status: 0, msg: String(err) });
    }
});


  return router;
};
