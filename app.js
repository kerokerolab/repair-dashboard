(() => {
  "use strict";

  const STORAGE_KEY = "parktron_repair_dash_cfg_v1";
  const WEEKDAYS = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"];
  const TIME_SLOTS = ["上午(08-12)", "中午(12-14)", "下午(14-18)", "晚間(18-22)", "深夜(22後)"];
  const PAGE_SIZE = 20;

  // In-memory state (wiped on logout)
  let rawTickets = [];
  let rawSecurity = [];
  let filteredTickets = [];
  let filteredSecurity = [];
  let currentMode = null; // "gas" | "xlsx"
  let currentConfig = { url: "", token: "" };
  let granularity = "week"; // "day" | "week" | "month"
  let activeTab = "tickets"; // "tickets" | "security"
  let currentPage = 1;

  // ECharts instances
  let chartTrend = null;
  let chartCat = null;
  let chartEc = null;
  let chartSec = null;

  const $ = (id) => document.getElementById(id);

  // ==================== Utility Helpers ====================
  function pad2(n) { return String(n).padStart(2, "0"); }

  function formatDateStr(val) {
    if (!val && val !== 0) return "";
    if (typeof val === "number") {
      // Excel serial date
      const utcDays = Math.floor(val - 25569);
      const d = new Date(utcDays * 86400 * 1000);
      return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    }
    const s = String(val).trim().replace(/\//g, "-").replace(/\./g, "-");
    const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    return s;
  }

  function formatTimeStr(val) {
    if (val === null || val === undefined || val === "") return "";
    if (typeof val === "number") {
      const totalMins = Math.round((val % 1) * 24 * 60);
      const h = Math.floor(totalMins / 60) % 24;
      const m = totalMins % 60;
      return `${pad2(h)}:${pad2(m)}`;
    }
    const s = String(val).trim();
    const m = s.match(/(\d{1,2}):(\d{2})/);
    if (m) return `${pad2(m[1])}:${m[2]}`;
    return s;
  }

  function getWeekdayFromDate(dateStr) {
    if (!dateStr) return "";
    const parts = dateStr.split("-").map(Number);
    if (parts.length !== 3) return "";
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    const idx = (d.getDay() + 6) % 7; // Mon=0..Sun=6
    return WEEKDAYS[idx] || "";
  }

  function getWeekKey(dateStr) {
    if (!dateStr) return "";
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const jan1 = new Date(y, 0, 1);
    const offset = (jan1.getDay() + 6) % 7;
    const dayOfYear = Math.floor((dt - jan1) / 86400000);
    const wk = Math.floor((dayOfYear + offset) / 7) + 1;
    return `${y}-W${pad2(wk)}`;
  }

  function getTimeSlot(timeStr) {
    const m = String(timeStr || "").match(/^(\d{1,2}):/);
    if (!m) return "上午(08-12)";
    const h = parseInt(m[1], 10);
    if (h < 12) return "上午(08-12)";
    if (h < 14) return "中午(12-14)";
    if (h < 18) return "下午(14-18)";
    if (h < 22) return "晚間(18-22)";
    return "深夜(22後)";
  }

  function normalizeTicket(r) {
    const date = formatDateStr(r["派勤日期"]);
    const time = formatTimeStr(r["派勤時間"]);
    return {
      tid: String(r["派勤案號"] || "").trim(),
      date,
      time,
      ym: date ? date.slice(0, 7) : String(r["年份月份"] || "").trim(),
      yw: date ? getWeekKey(date) : String(r["年度週別"] || "").trim(),
      weekday: r["星期"] && !String(r["星期"]).startsWith("=") ? String(r["星期"]).trim() : getWeekdayFromDate(date),
      sender: String(r["派單人員"] || "").trim(),
      store: String(r["門市名稱"] || "").trim(),
      city: String(r["縣市"] || "").trim(),
      dist: String(r["行政區"] || "").trim(),
      addr: String(r["門市地址"] || "").trim(),
      cat: String(r["故障設備大類"] || "其他").trim(),
      ec: String(r["錯誤代碼"] || "無代碼").trim(),
      desc: String(r["異常描述"] || "").trim(),
      part: String(r["主要更換/攜帶料件"] || "").trim(),
      bpart: String(r["備用料件"] || "").trim(),
      cash: String(r["涉及鈔票補回"] || "否").trim(),
    };
  }

  function normalizeSecurity(r) {
    const date = formatDateStr(r["發生日期"]);
    const time = formatTimeStr(r["發生時間"]);
    const slotRaw = String(r["時段分組"] || "").trim();
    const wdRaw = String(r["星期"] || "").trim();
    return {
      id: String(r["事件編號"] || "").trim(),
      date,
      time,
      slot: slotRaw && !slotRaw.startsWith("=") ? slotRaw : getTimeSlot(time),
      weekday: wdRaw && !wdRaw.startsWith("=") ? wdRaw : getWeekdayFromDate(date),
      ym: date ? date.slice(0, 7) : String(r["年份月份"] || "").trim(),
      sender: String(r["回報人員"] || "").trim(),
      region: String(r["提及區域/門市"] || "未指定").trim(),
      etype: String(r["異常類型"] || "無人力/無法配合").trim(),
      content: String(r["原始對話內容"] || "").trim(),
    };
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ==================== Data Loading ====================
  async function connectGAS(url, token, remember) {
    const errEl = $("auth-error");
    const btn = $("btn-connect");
    const btnText = $("btn-connect-text");
    errEl.classList.add("hidden");
    btn.disabled = true;
    btnText.textContent = "連線驗證與資料載入中...";

    try {
      const resp = await fetch(url.trim(), {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ token: token }),
        redirect: "follow",
      });
      if (!resp.ok) throw new Error(`HTTP 錯誤 (${resp.status})`);
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "驗證失敗");

      currentMode = "gas";
      currentConfig = { url: url.trim(), token };
      if (remember) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(currentConfig));
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }

      loadDataAndEnter(data.tickets || [], data.security || [], `Google Sheet (GAS)`, data.updatedAt || "");
    } catch (err) {
      errEl.textContent = `連線失敗：${err.message}（請確認 GAS 已部署為「所有人可存取」且密碼正確）`;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btnText.textContent = "連線並載入儀表板";
    }
  }

  function loadLocalXlsx(file) {
    const errEl = $("auth-error");
    errEl.classList.add("hidden");
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const wb = XLSX.read(new Uint8Array(e.target.result), { type: "array" });
        const wsT = wb.Sheets["01_維修派勤主表"];
        const wsS = wb.Sheets["02_保全無法配合紀錄"];
        if (!wsT) throw new Error("找不到「01_維修派勤主表」工作表，請確認為 v2 資料庫格式。");

        const tRows = XLSX.utils.sheet_to_json(wsT, { defval: "" });
        const sRows = wsS ? XLSX.utils.sheet_to_json(wsS, { defval: "" }) : [];

        currentMode = "xlsx";
        loadDataAndEnter(tRows, sRows, `本機離線：${file.name}`, "本機檔案");
      } catch (err) {
        errEl.textContent = `讀取 Excel 失敗：${err.message}`;
        errEl.classList.remove("hidden");
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function loadDataAndEnter(ticketsArr, securityArr, badgeText, updatedStr) {
    rawTickets = ticketsArr.map(normalizeTicket).filter((t) => t.date && t.store);
    rawSecurity = securityArr.map(normalizeSecurity).filter((s) => s.date);

    $("source-badge").textContent = badgeText;
    $("updated-at").textContent = updatedStr ? `資料更新：${updatedStr}` : "";
    $("btn-refresh").classList.toggle("hidden", currentMode !== "gas");
    $("btn-share-modal").classList.toggle("hidden", currentMode !== "gas");

    $("auth-screen").classList.add("hidden");
    $("dashboard-app").classList.remove("hidden");

    initFilterOptions();
    initCharts();
    applyFilters();
  }

  function logoutAndClear() {
    localStorage.removeItem(STORAGE_KEY);
    rawTickets = [];
    rawSecurity = [];
    filteredTickets = [];
    filteredSecurity = [];
    currentConfig = { url: "", token: "" };
    currentMode = null;
    $("input-gas-url").value = "";
    $("input-token").value = "";
    $("dashboard-app").classList.add("hidden");
    $("auth-screen").classList.remove("hidden");
  }

  // ==================== Filter Controls ====================
  function populateSelect(el, items, defaultLabel) {
    const prev = el.value;
    el.innerHTML = `<option value="">${defaultLabel}</option>` +
      items.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("");
    if (items.includes(prev)) el.value = prev;
  }

  function initFilterOptions() {
    const dates = rawTickets.map((t) => t.date).sort();
    const minDate = dates[0] || "";
    const maxDate = dates[dates.length - 1] || "";
    $("f-start").value = minDate;
    $("f-end").value = maxDate;
    $("f-start").dataset.min = minDate;
    $("f-end").dataset.max = maxDate;

    const cities = [...new Set(rawTickets.map((t) => t.city).filter(Boolean))].sort();
    populateSelect($("f-city"), cities, "全部縣市");
    updateDistrictOptions();

    const cats = [...new Set(rawTickets.map((t) => t.cat).filter(Boolean))];
    populateSelect($("f-cat"), cats, "全部類別");

    const ecCounts = {};
    rawTickets.forEach((t) => { ecCounts[t.ec] = (ecCounts[t.ec] || 0) + 1; });
    const ecs = Object.keys(ecCounts).sort((a, b) => ecCounts[b] - ecCounts[a]);
    populateSelect($("f-ec"), ecs, "全部代碼");

    $("f-repeat").value = "1";
    $("f-cash").value = "";
    $("f-search").value = "";
  }

  function updateDistrictOptions() {
    const city = $("f-city").value;
    const dists = [...new Set(
      rawTickets.filter((t) => !city || t.city === city).map((t) => t.dist).filter(Boolean)
    )].sort();
    populateSelect($("f-dist"), dists, "全部行政區");
  }

  function applyDatePreset(days) {
    const minDate = $("f-start").dataset.min || "";
    const maxDate = $("f-end").dataset.max || "";
    if (!maxDate) return;

    document.querySelectorAll(".preset-btn").forEach((b) => {
      const isActive = b.dataset.preset === String(days);
      b.classList.toggle("bg-slate-800", isActive);
      b.classList.toggle("text-white", isActive);
      b.classList.toggle("border-slate-800", isActive);
    });

    if (days === "all") {
      $("f-start").value = minDate;
      $("f-end").value = maxDate;
    } else {
      const [y, m, d] = maxDate.split("-").map(Number);
      const endDt = new Date(y, m - 1, d);
      endDt.setDate(endDt.getDate() - (Number(days) - 1));
      const startStr = `${endDt.getFullYear()}-${pad2(endDt.getMonth() + 1)}-${pad2(endDt.getDate())}`;
      $("f-start").value = startStr < minDate ? minDate : startStr;
      $("f-end").value = maxDate;
    }
    applyFilters();
  }

  function applyFilters() {
    const start = $("f-start").value;
    const end = $("f-end").value;
    const city = $("f-city").value;
    const dist = $("f-dist").value;
    const cat = $("f-cat").value;
    const ec = $("f-ec").value;
    const repeatMin = Number($("f-repeat").value || 1);
    const cash = $("f-cash").value;
    const kw = $("f-search").value.trim().toLowerCase();

    // First pass filter on tickets
    let base = rawTickets.filter((t) => {
      if (start && t.date < start) return false;
      if (end && t.date > end) return false;
      if (city && t.city !== city) return false;
      if (dist && t.dist !== dist) return false;
      if (cat && t.cat !== cat) return false;
      if (ec && t.ec !== ec) return false;
      if (cash && t.cash !== cash) return false;
      if (kw && !(
        t.store.toLowerCase().includes(kw) ||
        t.tid.toLowerCase().includes(kw) ||
        t.desc.toLowerCase().includes(kw) ||
        t.addr.toLowerCase().includes(kw)
      )) return false;
      return true;
    });

    // Repeat store threshold filter (within current filtered scope)
    if (repeatMin > 1) {
      const cntMap = {};
      base.forEach((t) => { cntMap[t.store] = (cntMap[t.store] || 0) + 1; });
      base = base.filter((t) => cntMap[t.store] >= repeatMin);
    }

    filteredTickets = base;

    // Filter security events by date range & optional city/keyword
    filteredSecurity = rawSecurity.filter((s) => {
      if (start && s.date < start) return false;
      if (end && s.date > end) return false;
      if (kw && !(s.region.toLowerCase().includes(kw) || s.content.toLowerCase().includes(kw))) return false;
      return true;
    });

    currentPage = 1;
    renderAll();
  }

  // ==================== Rendering ====================
  function initCharts() {
    if (!chartTrend) chartTrend = echarts.init($("chart-trend"));
    if (!chartCat) chartCat = echarts.init($("chart-cat"));
    if (!chartEc) chartEc = echarts.init($("chart-ec"));
    if (!chartSec) chartSec = echarts.init($("chart-sec-heatmap"));

    chartCat.off("click");
    chartCat.on("click", (params) => {
      if (!params.name) return;
      $("f-cat").value = $("f-cat").value === params.name ? "" : params.name;
      applyFilters();
    });

    chartEc.off("click");
    chartEc.on("click", (params) => {
      if (!params.name) return;
      $("f-ec").value = $("f-ec").value === params.name ? "" : params.name;
      applyFilters();
    });

    window.addEventListener("resize", () => {
      chartTrend && chartTrend.resize();
      chartCat && chartCat.resize();
      chartEc && chartEc.resize();
      chartSec && chartSec.resize();
    });
  }

  function renderAll() {
    renderKPIs();
    renderTrendChart();
    renderCatChart();
    renderEcChart();
    renderRepeatTable();
    renderSecHeatmap();
    renderDetailTable();
  }

  function renderKPIs() {
    const total = filteredTickets.length;
    const uniqueDays = new Set(filteredTickets.map((t) => t.date)).size || 1;
    const scrCnt = filteredTickets.filter((t) => t.cat === "SCR紙鈔循環機").length;
    const cashCnt = filteredTickets.filter((t) => t.cash === "是").length;

    const storeCnt = {};
    filteredTickets.forEach((t) => { storeCnt[t.store] = (storeCnt[t.store] || 0) + 1; });
    const uniqueStores = Object.keys(storeCnt).length;
    const repeatStores = Object.values(storeCnt).filter((c) => c >= 2).length;

    $("kpi-total").textContent = total.toLocaleString();
    $("kpi-daily-avg").textContent = `日均 ${(total / uniqueDays).toFixed(1)} 件（${uniqueDays} 天）`;
    $("kpi-scr-pct").textContent = total ? `${((scrCnt / total) * 100).toFixed(1)}%` : "0.0%";
    $("kpi-scr-cnt").textContent = `${scrCnt.toLocaleString()} 件`;
    $("kpi-repeat-stores").textContent = repeatStores.toLocaleString();
    $("kpi-unique-stores").textContent = `區間涵蓋 ${uniqueStores.toLocaleString()} 間門市`;
    $("kpi-cash").textContent = cashCnt.toLocaleString();
    $("kpi-cash-pct").textContent = total ? `佔總單數 ${((cashCnt / total) * 100).toFixed(1)}%` : "佔總單數 0.0%";

    const secTotal = filteredSecurity.length;
    $("kpi-sec").textContent = secTotal.toLocaleString();
    if (secTotal > 0) {
      const slotCnt = {};
      filteredSecurity.forEach((s) => { slotCnt[s.slot] = (slotCnt[s.slot] || 0) + 1; });
      const topSlot = Object.entries(slotCnt).sort((a, b) => b[1] - a[1])[0];
      $("kpi-sec-peak").textContent = `尖峰：${topSlot[0]}（${topSlot[1]}次）`;
    } else {
      $("kpi-sec-peak").textContent = "區間內無紀錄";
    }

    $("tab-cnt-tickets").textContent = total.toLocaleString();
    $("tab-cnt-sec").textContent = secTotal.toLocaleString();
    $("active-filter-hint").textContent = `顯示 ${total.toLocaleString()} / ${rawTickets.length.toLocaleString()} 筆派勤單`;
  }

  function renderTrendChart() {
    const buckets = {};
    filteredTickets.forEach((t) => {
      const k = granularity === "day" ? t.date : granularity === "week" ? t.yw : t.ym;
      if (!buckets[k]) buckets[k] = { total: 0, scr: 0 };
      buckets[k].total++;
      if (t.cat === "SCR紙鈔循環機") buckets[k].scr++;
    });
    const keys = Object.keys(buckets).sort();
    const totals = keys.map((k) => buckets[k].total);
    const scrPcts = keys.map((k) => Number(((buckets[k].scr / buckets[k].total) * 100).toFixed(1)));

    chartTrend.setOption({
      tooltip: { trigger: "axis" },
      legend: { data: ["派勤筆數", "SCR 佔比 (%)"], bottom: 0 },
      grid: { left: 48, right: 52, top: 24, bottom: 42 },
      xAxis: { type: "category", data: keys, axisLabel: { fontSize: 11 } },
      yAxis: [
        { type: "value", name: "筆數", splitLine: { lineStyle: { color: "#f1f5f9" } } },
        { type: "value", name: "SCR%", min: 0, max: 100, axisLabel: { formatter: "{value}%" }, splitLine: { show: false } }
      ],
      series: [
        { name: "派勤筆數", type: "bar", data: totals, itemStyle: { color: "#1e3a5f", borderRadius: [4, 4, 0, 0] }, barMaxWidth: 32 },
        { name: "SCR 佔比 (%)", type: "line", yAxisIndex: 1, data: scrPcts, smooth: true, itemStyle: { color: "#d97706" }, lineStyle: { width: 2 } }
      ]
    }, true);
  }

  function renderCatChart() {
    const cnt = {};
    filteredTickets.forEach((t) => { cnt[t.cat] = (cnt[t.cat] || 0) + 1; });
    const entries = Object.entries(cnt).sort((a, b) => a[1] - b[1]);
    const total = filteredTickets.length || 1;
    const activeCat = $("f-cat").value;

    chartCat.setOption({
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        formatter: (p) => {
          const item = p[0];
          return `${item.name}<br/>筆數：<b>${item.value}</b>（${((item.value / total) * 100).toFixed(1)}%）`;
        }
      },
      grid: { left: 130, right: 48, top: 12, bottom: 24 },
      xAxis: { type: "value", splitLine: { lineStyle: { color: "#f1f5f9" } } },
      yAxis: { type: "category", data: entries.map((e) => e[0]), axisLabel: { fontSize: 11 } },
      series: [{
        type: "bar",
        data: entries.map((e) => ({
          value: e[1],
          itemStyle: { color: e[0] === activeCat ? "#d97706" : "#2563eb", borderRadius: [0, 4, 4, 0] }
        })),
        label: { show: true, position: "right", fontSize: 10, formatter: (p) => `${p.value} (${((p.value / total) * 100).toFixed(1)}%)` }
      }]
    }, true);
  }

  function renderEcChart() {
    const cnt = {};
    filteredTickets.forEach((t) => { cnt[t.ec] = (cnt[t.ec] || 0) + 1; });
    const top12 = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 12);
    const activeEc = $("f-ec").value;

    chartEc.setOption({
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      grid: { left: 45, right: 16, top: 20, bottom: 48 },
      xAxis: { type: "category", data: top12.map((e) => e[0]), axisLabel: { rotate: 30, fontSize: 11 } },
      yAxis: { type: "value", splitLine: { lineStyle: { color: "#f1f5f9" } } },
      series: [{
        type: "bar",
        data: top12.map((e) => ({
          value: e[1],
          itemStyle: { color: e[0] === activeEc ? "#d97706" : "#0f766e", borderRadius: [4, 4, 0, 0] }
        })),
        label: { show: true, position: "top", fontSize: 10 }
      }]
    }, true);
  }

  function renderRepeatTable() {
    const map = {};
    filteredTickets.forEach((t) => {
      if (!map[t.store]) map[t.store] = { store: t.store, city: t.city, count: 0, cats: {} };
      map[t.store].count++;
      map[t.store].cats[t.cat] = (map[t.store].cats[t.cat] || 0) + 1;
    });
    const top25 = Object.values(map).sort((a, b) => b.count - a.count).slice(0, 25);
    const tbody = $("tbody-repeat");

    if (!top25.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="py-8 text-center text-slate-400">無符合條件之門市</td></tr>`;
      return;
    }

    tbody.innerHTML = top25.map((row, idx) => {
      const topCat = Object.entries(row.cats).sort((a, b) => b[1] - a[1])[0][0];
      const badgeCls = row.count >= 5 ? "bg-rose-100 text-rose-800 font-bold" : row.count >= 3 ? "bg-amber-100 text-amber-800 font-semibold" : "bg-slate-100 text-slate-700";
      return `
        <tr class="hover:bg-blue-50/70 cursor-pointer transition" data-store="${escapeHtml(row.store)}">
          <td class="py-2 px-2.5 text-center text-slate-500">${idx + 1}</td>
          <td class="py-2 px-2.5 font-semibold text-blue-800 underline decoration-dotted">${escapeHtml(row.store)}</td>
          <td class="py-2 px-2.5 text-slate-600">${escapeHtml(row.city)}</td>
          <td class="py-2 px-2.5 text-right"><span class="px-2 py-0.5 rounded-full ${badgeCls}">${row.count}</span></td>
          <td class="py-2 px-2.5 text-slate-600">${escapeHtml(topCat)}</td>
        </tr>
      `;
    }).join("");

    tbody.querySelectorAll("tr[data-store]").forEach((tr) => {
      tr.addEventListener("click", () => openStoreTimeline(tr.dataset.store));
    });
  }

  function openStoreTimeline(storeName) {
    const items = filteredTickets
      .filter((t) => t.store === storeName)
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

    $("modal-store-title").textContent = `${storeName} — 歷史報修時間軸`;
    $("modal-store-sub").textContent = `篩選區間內共報修 ${items.length} 次${items[0]?.addr ? " ｜ " + items[0].addr : ""}`;

    let prevDate = null;
    $("modal-store-body").innerHTML = items.map((t, i) => {
      let gapHtml = "";
      if (prevDate) {
        const diffDays = Math.round((new Date(t.date) - new Date(prevDate)) / 86400000);
        const gapCls = diffDays <= 7 ? "bg-rose-100 text-rose-800" : "bg-slate-100 text-slate-600";
        gapHtml = `<span class="ml-2 px-2 py-0.5 rounded-full text-[11px] font-medium ${gapCls}">距上次 ${diffDays} 天</span>`;
      }
      prevDate = t.date;
      return `
        <div class="border border-slate-200 rounded-xl p-3.5 bg-slate-50/70">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
            <div>
              <span class="font-bold text-slate-900">#${i + 1} ｜ ${t.date} ${t.time} (${t.weekday})</span>
              ${gapHtml}
            </div>
            <span class="font-mono text-[11px] text-slate-500">案號：${escapeHtml(t.tid || "-")}</span>
          </div>
          <div class="flex flex-wrap gap-1.5 mb-1.5">
            <span class="px-2 py-0.5 rounded bg-blue-100 text-blue-800 font-medium">${escapeHtml(t.cat)}</span>
            <span class="px-2 py-0.5 rounded bg-teal-100 text-teal-800 font-mono">${escapeHtml(t.ec)}</span>
            ${t.cash === "是" ? `<span class="px-2 py-0.5 rounded bg-amber-100 text-amber-800">涉及鈔票補回</span>` : ""}
          </div>
          <p class="text-slate-700 leading-relaxed">${escapeHtml(t.desc)}</p>
          <p class="text-slate-500 mt-1">主要料件：${escapeHtml(t.part || "-")} ｜ 派單：${escapeHtml(t.sender)}</p>
        </div>
      `;
    }).join("");

    $("store-modal").classList.remove("hidden");
  }

  function renderSecHeatmap() {
    const grid = {};
    let maxVal = 1;
    filteredSecurity.forEach((s) => {
      const k = `${s.weekday}|${s.slot}`;
      grid[k] = (grid[k] || 0) + 1;
      if (grid[k] > maxVal) maxVal = grid[k];
    });

    const data = [];
    WEEKDAYS.forEach((wd, yIdx) => {
      TIME_SLOTS.forEach((slot, xIdx) => {
        data.push([xIdx, yIdx, grid[`${wd}|${slot}`] || 0]);
      });
    });

    chartSec.setOption({
      tooltip: {
        position: "top",
        formatter: (p) => `${WEEKDAYS[p.value[1]]} ｜ ${TIME_SLOTS[p.value[0]]}<br/>無法配合：<b>${p.value[2]} 次</b>`
      },
      grid: { left: 62, right: 20, top: 14, bottom: 48 },
      xAxis: { type: "category", data: TIME_SLOTS, splitArea: { show: true }, axisLabel: { fontSize: 11 } },
      yAxis: { type: "category", data: WEEKDAYS, inverse: true, splitArea: { show: true }, axisLabel: { fontSize: 11 } },
      visualMap: {
        min: 0,
        max: maxVal,
        calculable: false,
        orient: "horizontal",
        left: "center",
        bottom: 0,
        inRange: { color: ["#f8fafc", "#fef08a", "#fb923c", "#e11d48"] }
      },
      series: [{
        type: "heatmap",
        data,
        label: { show: true, fontSize: 11, color: "#1e293b" },
        emphasis: { itemStyle: { shadowBlur: 6, shadowColor: "rgba(0,0,0,0.25)" } }
      }]
    }, true);
  }

  function renderDetailTable() {
    const thead = $("detail-thead");
    const tbody = $("detail-tbody");
    const list = activeTab === "tickets" ? filteredTickets : filteredSecurity;
    const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (currentPage > totalPages) currentPage = totalPages;
    const slice = list.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

    if (activeTab === "tickets") {
      thead.innerHTML = `<tr>
        <th class="py-2 px-3">案號</th><th class="py-2 px-3">日期時間</th><th class="py-2 px-3">門市</th>
        <th class="py-2 px-3">縣市/區</th><th class="py-2 px-3">設備大類</th><th class="py-2 px-3">錯誤代碼</th>
        <th class="py-2 px-3">鈔票補回</th><th class="py-2 px-3">主要料件</th><th class="py-2 px-3">異常描述</th>
      </tr>`;
      tbody.innerHTML = slice.length ? slice.map((t) => `
        <tr class="hover:bg-slate-50">
          <td class="py-2 px-3 font-mono text-slate-600">${escapeHtml(t.tid)}</td>
          <td class="py-2 px-3">${t.date} ${t.time}</td>
          <td class="py-2 px-3 font-semibold text-blue-800 cursor-pointer underline decoration-dotted" data-store-link="${escapeHtml(t.store)}">${escapeHtml(t.store)}</td>
          <td class="py-2 px-3 text-slate-600">${escapeHtml(t.city)}${escapeHtml(t.dist)}</td>
          <td class="py-2 px-3">${escapeHtml(t.cat)}</td>
          <td class="py-2 px-3 font-mono">${escapeHtml(t.ec)}</td>
          <td class="py-2 px-3 text-center">${t.cash === "是" ? '<span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">是</span>' : "否"}</td>
          <td class="py-2 px-3 text-slate-600">${escapeHtml(t.part)}</td>
          <td class="py-2 px-3 max-w-md truncate" title="${escapeHtml(t.desc)}">${escapeHtml(t.desc)}</td>
        </tr>
      `).join("") : `<tr><td colspan="9" class="py-8 text-center text-slate-400">無符合條件之派勤紀錄</td></tr>`;

      tbody.querySelectorAll("[data-store-link]").forEach((td) => {
        td.addEventListener("click", () => openStoreTimeline(td.dataset.storeLink));
      });
    } else {
      thead.innerHTML = `<tr>
        <th class="py-2 px-3">事件編號</th><th class="py-2 px-3">日期時間</th><th class="py-2 px-3">星期</th>
        <th class="py-2 px-3">時段分組</th><th class="py-2 px-3">提及區域/門市</th><th class="py-2 px-3">異常類型</th>
        <th class="py-2 px-3">回報人員</th><th class="py-2 px-3">原始對話內容</th>
      </tr>`;
      tbody.innerHTML = slice.length ? slice.map((s) => `
        <tr class="hover:bg-slate-50">
          <td class="py-2 px-3 font-mono text-slate-600">${escapeHtml(s.id)}</td>
          <td class="py-2 px-3">${s.date} ${s.time}</td>
          <td class="py-2 px-3">${escapeHtml(s.weekday)}</td>
          <td class="py-2 px-3">${escapeHtml(s.slot)}</td>
          <td class="py-2 px-3 font-medium text-rose-700">${escapeHtml(s.region)}</td>
          <td class="py-2 px-3">${escapeHtml(s.etype)}</td>
          <td class="py-2 px-3 text-slate-600">${escapeHtml(s.sender)}</td>
          <td class="py-2 px-3 max-w-lg truncate" title="${escapeHtml(s.content)}">${escapeHtml(s.content)}</td>
        </tr>
      `).join("") : `<tr><td colspan="8" class="py-8 text-center text-slate-400">區間內無保全無法配合紀錄</td></tr>`;
    }

    $("page-info").textContent = `第 ${currentPage} / ${totalPages} 頁（共 ${list.length.toLocaleString()} 筆）`;
    $("btn-prev").disabled = currentPage <= 1;
    $("btn-next").disabled = currentPage >= totalPages;
  }

  function exportFilteredCsv() {
    const isT = activeTab === "tickets";
    const headers = isT
      ? ["派勤案號", "派勤日期", "派勤時間", "星期", "派單人員", "門市名稱", "縣市", "行政區", "故障設備大類", "錯誤代碼", "涉及鈔票補回", "主要料件", "異常描述"]
      : ["事件編號", "發生日期", "發生時間", "星期", "時段分組", "提及區域/門市", "異常類型", "回報人員", "原始對話內容"];
    const rows = isT
      ? filteredTickets.map((t) => [t.tid, t.date, t.time, t.weekday, t.sender, t.store, t.city, t.dist, t.cat, t.ec, t.cash, t.part, t.desc])
      : filteredSecurity.map((s) => [s.id, s.date, s.time, s.weekday, s.slot, s.region, s.etype, s.sender, s.content]);

    const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const csv = "\uFEFF" + [headers.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${isT ? "維修派勤篩選明細" : "保全無法配合篩選明細"}_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ==================== Share Safe #Hash Link ====================
  function updateShareUrl() {
    const includeToken = $("share-include-token").checked;
    const payload = includeToken ? { url: currentConfig.url, token: currentConfig.token } : { url: currentConfig.url };
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    const base = window.location.origin + window.location.pathname;
    $("share-url-output").value = `${base}#config=${encoded}`;
    $("share-copy-msg").classList.add("hidden");
  }

  function tryBootFromHashOrStorage() {
    // 1. Check URL #config=
    const hash = window.location.hash || "";
    const m = hash.match(/#config=([^&]+)/);
    if (m) {
      try {
        const cfg = JSON.parse(decodeURIComponent(escape(atob(m[1]))));
        // Immediately clean hash from URL bar for security
        history.replaceState(null, "", window.location.pathname + window.location.search);
        if (cfg.url) $("input-gas-url").value = cfg.url;
        if (cfg.token) {
          $("input-token").value = cfg.token;
          connectGAS(cfg.url, cfg.token, false);
          return;
        }
        return; // URL pre-filled, wait for user to enter token
      } catch (_) {}
    }

    // 2. Check localStorage
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && saved.url && saved.token) {
        $("input-gas-url").value = saved.url;
        $("input-token").value = saved.token;
        connectGAS(saved.url, saved.token, true);
      }
    } catch (_) {}
  }

  // ==================== Event Bindings ====================
  $("auth-form").addEventListener("submit", (e) => {
    e.preventDefault();
    connectGAS($("input-gas-url").value, $("input-token").value, $("input-remember").checked);
  });

  $("btn-toggle-pw").addEventListener("click", () => {
    const inp = $("input-token");
    const isPw = inp.type === "password";
    inp.type = isPw ? "text" : "password";
    $("btn-toggle-pw").textContent = isPw ? "隱藏" : "顯示";
  });

  $("input-xlsx").addEventListener("change", (e) => {
    if (e.target.files && e.target.files[0]) loadLocalXlsx(e.target.files[0]);
  });

  const dz = $("drop-zone");
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add("border-slate-800", "bg-slate-100");
  }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.remove("border-slate-800", "bg-slate-100");
  }));
  dz.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) loadLocalXlsx(file);
  });

  $("btn-refresh").addEventListener("click", () => {
    if (currentMode === "gas" && currentConfig.url && currentConfig.token) {
      connectGAS(currentConfig.url, currentConfig.token, $("input-remember").checked);
    }
  });
  $("btn-switch-source").addEventListener("click", () => {
    $("dashboard-app").classList.add("hidden");
    $("auth-screen").classList.remove("hidden");
  });
  $("btn-logout").addEventListener("click", logoutAndClear);

  // Filter bindings
  ["f-start", "f-end", "f-dist", "f-cat", "f-ec", "f-repeat", "f-cash"].forEach((id) => {
    $(id).addEventListener("change", applyFilters);
  });
  $("f-city").addEventListener("change", () => {
    updateDistrictOptions();
    applyFilters();
  });
  $("f-search").addEventListener("input", applyFilters);

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => applyDatePreset(btn.dataset.preset));
  });

  $("btn-reset-filters").addEventListener("click", () => {
    initFilterOptions();
    applyDatePreset("all");
  });

  document.querySelectorAll(".gran-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      granularity = btn.dataset.gran;
      document.querySelectorAll(".gran-btn").forEach((b) => {
        const active = b.dataset.gran === granularity;
        b.classList.toggle("bg-slate-900", active);
        b.classList.toggle("text-white", active);
      });
      renderTrendChart();
    });
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      currentPage = 1;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        const active = b.dataset.tab === activeTab;
        b.classList.toggle("bg-slate-900", active);
        b.classList.toggle("text-white", active);
        b.classList.toggle("font-medium", active);
        b.classList.toggle("text-slate-600", !active);
      });
      renderDetailTable();
    });
  });

  $("btn-prev").addEventListener("click", () => { if (currentPage > 1) { currentPage--; renderDetailTable(); } });
  $("btn-next").addEventListener("click", () => { currentPage++; renderDetailTable(); });
  $("btn-export-csv").addEventListener("click", exportFilteredCsv);

  // Modals
  $("btn-close-store-modal").addEventListener("click", () => $("store-modal").classList.add("hidden"));
  $("store-modal").addEventListener("click", (e) => { if (e.target === $("store-modal")) $("store-modal").classList.add("hidden"); });

  $("btn-share-modal").addEventListener("click", () => {
    updateShareUrl();
    $("share-modal").classList.remove("hidden");
  });
  $("share-include-token").addEventListener("change", updateShareUrl);
  $("btn-close-share").addEventListener("click", () => $("share-modal").classList.add("hidden"));
  $("share-modal").addEventListener("click", (e) => { if (e.target === $("share-modal")) $("share-modal").classList.add("hidden"); });
  $("btn-copy-share").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("share-url-output").value);
      $("share-copy-msg").classList.remove("hidden");
    } catch (_) {
      $("share-url-output").select();
      document.execCommand("copy");
      $("share-copy-msg").classList.remove("hidden");
    }
  });

  // Boot
  tryBootFromHashOrStorage();
})();
