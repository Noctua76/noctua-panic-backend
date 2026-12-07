function analyticsError(status, code) {
  return Object.assign(new Error(code), { analyticsStatus: status, analyticsCode: code });
}

function analyticsScope(req, overview = false) {
  const auth = req.auth;
  const companyId = Number(auth?.effective_company_id);
  if (!Number.isSafeInteger(companyId) || companyId <= 0 || companyId > 2147483647) {
    throw analyticsError(403, "TENANT_REQUIRED");
  }
  if (auth.is_system_owner !== true &&
      !(Array.isArray(auth.permissions) && auth.permissions.includes("analytics.view"))) {
    throw analyticsError(403, "PERMISSION_DENIED");
  }
  if (overview) {
    const rawDays = req.query?.days ?? "30";
    if (typeof rawDays !== "string" || !["7", "30", "90"].includes(rawDays)) throw analyticsError(400, "INVALID_ANALYTICS_FILTER");
    return { companyId, days: Number(rawDays) };
  }
  const rawSite = req.params.siteId;
  const rawDays = req.query.days ?? "30";
  const siteId = Number(rawSite), days = Number(rawDays);
  if (typeof rawSite !== "string" || !/^[1-9]\d*$/.test(rawSite) || !Number.isSafeInteger(siteId) ||
      siteId > 2147483647 || typeof rawDays !== "string" || !["7", "30", "90"].includes(rawDays)) {
    throw analyticsError(400, "INVALID_ANALYTICS_FILTER");
  }
  return { companyId, siteId, days };
}

function analyticsFailure(res, error) {
  if (res.headersSent) return;
  const known = [400, 403, 404, 413, 429, 503].includes(error?.analyticsStatus);
  if (!known) console.error("SITE_ANALYTICS_UNAVAILABLE");
  return res.status(known ? error.analyticsStatus : 503).json({
    status: "error", code: known ? error.analyticsCode : "SITE_ANALYTICS_UNAVAILABLE"
  });
}

function analyticsRoute(pool, load, overview = false) {
  return async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const { companyId, siteId, days } = analyticsScope(req, overview);
      return res.json(await load(pool, companyId, siteId, days));
    } catch (error) {
      return analyticsFailure(res, error);
    }
  };
}

module.exports = { analyticsScope, analyticsError, analyticsFailure, analyticsRoute };
