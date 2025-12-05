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

 
/* ---------------- LOGOUT DEVICE (FINAL FIXED) ---------------- */
router.post('/logout-device', async (req, res) => {
    const { api_key, client_id, device_id } = req.body || {};

    if (!api_key || !client_id || !device_id)
        return res.json({ status: 0, msg: "Missing fields" });

    try {
        const api = await getApiKeyRow(api_key);
        if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

        const dev = await getDeviceById(device_id);
        if (!dev) return res.json({ status: 0, msg: "Device not found" });

        const runtime = clients[client_id];

        if (runtime?.client) {

            // 🚨 1) FORCE CLIENT TO BE READY (IMPORTANT)
            if (!runtime.ready) {
                try { await runtime.client.initialize(); } catch {}
            }

            // 🚨 2) TRUE LOGOUT — This sends unlink request to WhatsApp
            try { 
                await runtime.client.logout(); 
            } catch (e) {}

            // 🚨 3) Clear WhatsApp internal browser storage (MUST)
            try {
                await runtime.client.pupPage.evaluate(() => {
                    localStorage.clear();
                    sessionStorage.clear();
                });
            } catch (e) {}

            // 🚨 4) Destroy instance
            try { await runtime.client.destroy(); } catch {}
        }

        delete clients[client_id];

        // 🚨 5) Delete LocalAuth folder
        const base = path.join(process.cwd(), ".wwebjs_auth");
        const sessionFolder = path.join(base, `session-${client_id}`);
        if (fs.existsSync(sessionFolder)) {
            fs.rmSync(sessionFolder, { recursive: true, force: true });
        }

        // Update DB
        await dbQuery(
            "UPDATE devices SET status='disconnected', qr='' WHERE id=?",
            [device_id]
        );

        return res.json({ status: 1, msg: "Device logged out & unlinked successfully" });

    } catch (err) {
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

            // Ensure ready before logout
            if (!runtime.ready) {
                try { await runtime.client.initialize(); } catch {}
            }

            try { await runtime.client.logout(); } catch {}
            try {
                await runtime.client.pupPage.evaluate(() => {
                    localStorage.clear();
                    sessionStorage.clear();
                });
            } catch (e) {}
            try { await runtime.client.destroy(); } catch {}
        }

        delete clients[clientId];

        const base = path.join(process.cwd(), ".wwebjs_auth");
        const sessionFolder = path.join(base, `session-${clientId}`);
        if (fs.existsSync(sessionFolder)) {
            fs.rmSync(sessionFolder, { recursive: true, force: true });
        }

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
