/* 家庭血压记录 — 前端逻辑 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * 口令与云端存储
   * 说明：页面只公开一个“引导配置”地址，配置本身是密文；
   * 数据空间的地址与写入密钥都解密后才拿到，不在页面源码里。
   * ------------------------------------------------------------------ */
  var BOOT_ID = "bp-boot-c0f8c2ba";
  var BOOT_URL = "https://mantledb.sh/v2/" + BOOT_ID + "/config";
  var SESSION_KEY = "family-bp.session.v2";
  var KDF_ITERATIONS = 210000;
  var REFRESH_MS = 60000;

  var SEED = [
    {
      id: "seed-20261128",
      measuredAt: "2026-11-28T09:10",
      systolic: 157,
      diastolic: 111,
      heartRate: null,
      tookMedication: false,
      note: "上午测量"
    },
    {
      id: "seed-20261130",
      measuredAt: "2026-11-30T08:40",
      systolic: 143,
      diastolic: 103,
      heartRate: 76,
      tookMedication: true,
      note: "服药后 2 小时"
    },
    {
      id: "seed-20261201",
      measuredAt: "2026-12-01T08:35",
      systolic: 139,
      diastolic: 88,
      heartRate: 74,
      tookMedication: true,
      note: "服药后 2 小时"
    }
  ];

  var QUOTES = [
    "慢慢来，今天的这一小步也算数。",
    "数字会有起伏，你的惦记一直都在。",
    "量一次，记一笔，心里就多一点底。",
    "照顾家人的同时，也别忘了照顾自己。",
    "不着急，看看这段时间的变化就好。",
    "有记录，就有迹可循，不用被一个数字吓到。",
    "今天也辛苦你了，记得喝口温水。",
    "日子一天天过，记录也一页页攒起来了。",
    "稳一点比快一点更重要，我们一起看趋势。",
    "你在意的这些小事，家里人都感受得到。",
    "血压起起落落很正常，平常心就好。",
    "好好吃饭，好好睡觉，剩下的交给时间。",
    "今天能记下这一笔，已经很好了。",
    "有变化就记下来，下次复诊心里更有底。",
    "一次一次慢慢来，我们看的是长一点的路。",
    "家人之间的安心，就藏在这些细小的记录里。"
  ];

  var WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

  var STATUS = {
    high: { label: "明显偏高", tone: "high" },
    "elevated-down": { label: "仍偏高但在降", tone: "elevated" },
    elevated: { label: "仍偏高", tone: "elevated" },
    near: { label: "接近达标", tone: "near" }
  };

  var state = {
    records: null,
    updatedAt: "",
    saving: false,
    loading: false,
    rev: 0,
    tookMedication: true,
    unlocked: false,
    boot: null,
    bits: null,
    dataUrl: "",
    dataKey: "",
    bootKey: "",
    refreshTimer: null
  };

  var els = {};
  var pendingImport = null;

  /* ------------------------------------------------------------------ *
   * 工具函数
   * ------------------------------------------------------------------ */
  function $(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function toDate(value) {
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  function timeOf(record) {
    var d = toDate(record.measuredAt);
    return d ? d.getTime() : 0;
  }

  function sortedAsc(list) {
    return list.slice().sort(function (a, b) {
      return timeOf(a) - timeOf(b);
    });
  }

  function sortedDesc(list) {
    return list.slice().sort(function (a, b) {
      return timeOf(b) - timeOf(a);
    });
  }

  function dateLabel(value) {
    var d = toDate(value);
    if (!d) return "—";
    return d.getMonth() + 1 + "月" + d.getDate() + "日 " + WEEK[d.getDay()];
  }

  function timeLabel(value) {
    var d = toDate(value);
    if (!d) return "";
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function shortDate(value) {
    var d = toDate(value);
    if (!d) return "—";
    return pad2(d.getMonth() + 1) + "/" + pad2(d.getDate());
  }

  function localInputValue(date) {
    var d = date || new Date();
    return (
      d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
      "T" + pad2(d.getHours()) + ":" + pad2(d.getMinutes())
    );
  }

  function todayLine() {
    var d = new Date();
    return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日 " + WEEK[d.getDay()];
  }

  function quoteForToday() {
    var d = new Date();
    var key = d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
    var hash = 2166136261;
    for (var i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return QUOTES[(hash >>> 0) % QUOTES.length];
  }

  function statusOf(record, prev) {
    var s = Number(record.systolic);
    var d = Number(record.diastolic);
    if (s >= 160 || d >= 110) return "high";
    if (s >= 140 || d >= 90) {
      if (prev && s < Number(prev.systolic) && d < Number(prev.diastolic)) return "elevated-down";
      return "elevated";
    }
    return "near";
  }

  function conclusionFor(status, record, prev) {
    if (status === "high") {
      return "这次偏高得明显，先别慌，按医生交代的处理，留意有没有头痛、胸闷、看东西模糊。";
    }
    if (status === "elevated-down") {
      var dropped = prev
        ? (Number(prev.systolic) - Number(record.systolic)) + "/" + (Number(prev.diastolic) - Number(record.diastolic))
        : "";
      return "比上次降了" + (dropped ? " " + dropped : "") + "，药在起作用，继续按医嘱吃，别自己停。";
    }
    if (status === "elevated") {
      return "还在 140/90 以上，先按医嘱服药，晚一点再量一次看看。";
    }
    return "两个数字都到参考线下面了，保持现在的服药和作息就很好。";
  }

  function metaFor(record) {
    var parts = [];
    if (record.note) parts.push(String(record.note));
    parts.push(record.tookMedication ? "已服药" : "未服药");
    if (record.heartRate) parts.push("心率 " + record.heartRate);
    return parts.join(" · ");
  }

  function buildStatusMap(list) {
    var asc = sortedAsc(list);
    var map = {};
    asc.forEach(function (record, index) {
      map[record.id] = {
        status: statusOf(record, index > 0 ? asc[index - 1] : null),
        prev: index > 0 ? asc[index - 1] : null
      };
    });
    return map;
  }

  /* ------------------------------------------------------------------ *
   * 云端读写
   * ------------------------------------------------------------------ */
  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function request(url, options, retries) {
    var attempts = typeof retries === "number" ? retries : 1;
    var lastError;
    for (var i = 0; i <= attempts; i++) {
      var controller = new AbortController();
      var timer = setTimeout(function () {
        controller.abort();
      }, 30000);
      try {
        var response = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
        clearTimeout(timer);
        return response;
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if (i < attempts) await sleep(700 * (i + 1));
      }
    }
    throw lastError;
  }

  /* ------------------------------------------------------------------ *
   * 口令加密与引导配置
   * ------------------------------------------------------------------ */
  function toB64(bytes) {
    var arr = new Uint8Array(bytes);
    var text = "";
    for (var i = 0; i < arr.length; i++) text += String.fromCharCode(arr[i]);
    return btoa(text);
  }

  function fromB64(value) {
    var binary = atob(value);
    var arr = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
    return arr;
  }

  function timingSafeEqual(a, b) {
    if (a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  async function deriveBits(passcode, saltB64, iterations) {
    var baseKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(passcode),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    var bits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: fromB64(saltB64),
        iterations: iterations,
        hash: "SHA-256"
      },
      baseKey,
      256
    );
    return new Uint8Array(bits);
  }

  async function sha256B64(bytes) {
    var digest = await crypto.subtle.digest("SHA-256", bytes);
    return toB64(digest);
  }

  async function encryptConfig(payload, passcode) {
    var salt = crypto.getRandomValues(new Uint8Array(16));
    var saltB64 = toB64(salt);
    var bits = await deriveBits(passcode, saltB64, KDF_ITERATIONS);
    var verifier = await sha256B64(bits);
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var key = await crypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt"]);
    var ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv },
      key,
      new TextEncoder().encode(JSON.stringify(payload))
    );
    return {
      v: 2,
      kdf: { salt: saltB64, iterations: KDF_ITERATIONS },
      verifier: verifier,
      iv: toB64(iv),
      ciphertext: toB64(ciphertext),
      updatedAt: new Date().toISOString()
    };
  }

  async function decryptConfig(config, passcodeOrBits) {
    if (!config || !config.kdf || !config.iv || !config.ciphertext) {
      throw new Error("BAD_CONFIG");
    }
    var bits =
      passcodeOrBits instanceof Uint8Array
        ? passcodeOrBits
        : await deriveBits(String(passcodeOrBits), config.kdf.salt, config.kdf.iterations);
    var verifier = await sha256B64(bits);
    if (!timingSafeEqual(verifier, config.verifier)) throw new Error("BAD_PASSCODE");

    var key = await crypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["decrypt"]);
    var plaintext;
    try {
      plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromB64(config.iv) },
        key,
        fromB64(config.ciphertext)
      );
    } catch (error) {
      throw new Error("BAD_PASSCODE");
    }
    return {
      payload: JSON.parse(new TextDecoder().decode(plaintext)),
      bits: bits
    };
  }

  function applyBootPayload(boot, result) {
    var payload = result.payload || {};
    if (!payload.dataUrl || !payload.dataKey || !payload.bootKey) {
      throw new Error("BAD_CONFIG");
    }
    state.boot = boot;
    state.bits = result.bits;
    state.dataUrl = payload.dataUrl;
    state.dataKey = payload.dataKey;
    state.bootKey = payload.bootKey;
  }

  function readSession() {
    try {
      var session = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
      if (session && session.v === 2 && session.bootId === BOOT_ID && session.key) return session;
    } catch (error) {
      /* 忽略损坏的会话 */
    }
    return null;
  }

  function writeSession(bits) {
    try {
      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({ v: 2, bootId: BOOT_ID, key: toB64(bits) })
      );
    } catch (error) {
      /* 存储失败时只是下次需要重新输入 */
    }
  }

  function clearSession() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch (error) {
      /* 忽略 */
    }
  }

  async function fetchBootConfig() {
    var response = await request(
      BOOT_URL,
      { method: "GET", headers: { Accept: "application/json" }, cache: "no-store" },
      1
    );
    if (!response.ok) throw new Error("BOOT_HTTP_" + response.status);
    return response.json();
  }

  async function apiGet() {
    var response = await request(
      state.dataUrl,
      {
        method: "GET",
        headers: { Accept: "application/json", "X-Mantle-Key": state.dataKey },
        cache: "no-store"
      },
      1
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("读取失败（" + response.status + "）");
    return response.json();
  }

  async function apiPut(payload) {
    var response = await request(
      state.dataUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Mantle-Key": state.dataKey
        },
        body: JSON.stringify(payload)
      },
      1
    );
    if (!response.ok) throw new Error("保存失败（" + response.status + "）");
    return response.json();
  }

  async function putBootConfig(config) {
    var response = await request(
      BOOT_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Mantle-Key": state.bootKey
        },
        body: JSON.stringify(config)
      },
      1
    );
    if (!response.ok) throw new Error("口令配置保存失败（" + response.status + "）");
    return response.json();
  }

  /* ------------------------------------------------------------------ *
   * 同步状态与提示
   * ------------------------------------------------------------------ */
  var toastTimer = null;

  function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.add("is-show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.classList.remove("is-show");
    }, 2600);
  }

  function setSync(mode) {
    els.sync.dataset.state = mode;
    els.syncText.textContent = mode === "syncing" ? "同步中" : mode === "ok" ? "已同步" : "未同步";
  }

  /* ------------------------------------------------------------------ *
   * 渲染
   * ------------------------------------------------------------------ */
  function render() {
    if (state.records === null) return;
    var records = state.records;
    var statusMap = buildStatusMap(records);

    els.recordTotal.textContent = "共 " + records.length + " 次记录";
    els.allCount.textContent = records.length ? records.length + " 次" : "";

    renderRecent(records, statusMap);
    renderChart(records);
    renderAll(records, statusMap);
  }

  function renderRecent(records, statusMap) {
    if (!records.length) {
      els.recentList.innerHTML =
        '<div class="card list-empty">还没有记录，往下填一次就能看到了。</div>';
      return;
    }

    var items = sortedDesc(records).slice(0, 3);
    els.recentList.innerHTML = items
      .map(function (record) {
        var info = statusMap[record.id] || { status: "near", prev: null };
        var status = info.status;
        var meta = metaFor(record);
        return (
          '<article class="record" data-status="' + status + '">' +
          '<div class="record-top">' +
          '<div class="record-when">' +
          '<span class="record-date">' + esc(dateLabel(record.measuredAt)) + "</span>" +
          '<span class="record-time">' + esc(timeLabel(record.measuredAt)) + "</span>" +
          "</div>" +
          '<span class="tag">' + esc(STATUS[status].label) + "</span>" +
          "</div>" +
          '<div class="record-bp">' +
          '<span class="sys">' + esc(record.systolic) + "</span>" +
          '<span class="sep">/</span>' +
          '<span class="dia">' + esc(record.diastolic) + "</span>" +
          '<span class="unit">mmHg</span>' +
          "</div>" +
          (meta ? '<div class="record-meta">' + esc(meta) + "</div>" : "") +
          '<p class="record-conclusion">' + esc(conclusionFor(status, record, info.prev)) + "</p>" +
          '<div class="record-foot">' +
          '<button class="delete-btn" type="button" data-id="' + esc(record.id) + '" aria-label="删除这条记录">删除</button>' +
          "</div>" +
          "</article>"
        );
      })
      .join("");
  }

  function renderAll(records, statusMap) {
    if (!records.length) {
      els.allList.innerHTML = '<p class="list-empty">还没有记录，先记一次吧。</p>';
      return;
    }

    els.allList.innerHTML = sortedDesc(records)
      .map(function (record) {
        var info = statusMap[record.id] || { status: "near" };
        var status = info.status;
        return (
          '<div class="list-row" data-status="' + status + '">' +
          '<span class="list-date">' + esc(shortDate(record.measuredAt)) + " " + esc(timeLabel(record.measuredAt)) + "</span>" +
          '<span class="list-bp">' +
          '<span class="list-sys">' + esc(record.systolic) + "</span>" +
          '<span class="list-sep">/</span>' +
          '<span class="list-dia">' + esc(record.diastolic) + "</span>" +
          "</span>" +
          '<span class="list-side">' +
          '<span class="list-status"><i></i>' + esc(STATUS[status].label) + "</span>" +
          '<button class="delete-btn" type="button" data-id="' + esc(record.id) + '" aria-label="删除这条记录">删除</button>' +
          "</span>" +
          "</div>"
        );
      })
      .join("");
  }

  function renderChart(records) {
    var svg = els.trendChart;
    var asc = sortedAsc(records);

    if (!asc.length) {
      svg.innerHTML = "";
      els.chartEmpty.hidden = false;
      return;
    }
    els.chartEmpty.hidden = true;

    var W = 340;
    var H = 236;
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    var pad = { l: 36, r: 16, t: 22, b: 32 };
    var pw = W - pad.l - pad.r;
    var ph = H - pad.t - pad.b;
    var bottom = pad.t + ph;

    var values = [];
    asc.forEach(function (record) {
      values.push(Number(record.systolic), Number(record.diastolic));
    });

    var lo = Math.min(70, Math.min.apply(null, values.map(function (v) { return v - 10; })));
    var hi = Math.max(170, Math.max.apply(null, values.map(function (v) { return v + 10; })));
    lo = Math.floor(lo / 10) * 10;
    hi = Math.ceil(hi / 10) * 10;
    if (hi <= lo) hi = lo + 10;

    function x(i) {
      return asc.length === 1 ? pad.l + pw / 2 : pad.l + (pw * i) / (asc.length - 1);
    }
    function y(v) {
      return pad.t + ((hi - v) / (hi - lo)) * ph;
    }

    var parts = [];

    parts.push(
      '<defs><linearGradient id="sysArea" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="#1f4a3d" stop-opacity="0.11"/>' +
        '<stop offset="100%" stop-color="#1f4a3d" stop-opacity="0"/>' +
        "</linearGradient></defs>"
    );

    /* 横向网格 */
    var firstTick = Math.ceil(lo / 20) * 20;
    for (var tick = firstTick; tick <= hi; tick += 20) {
      if (tick === 140 || tick === 90) continue;
      var gy = y(tick);
      parts.push(
        '<line x1="' + pad.l + '" y1="' + gy + '" x2="' + (W - pad.r) + '" y2="' + gy +
          '" stroke="#e9e0cf" stroke-width="1"/>'
      );
      parts.push(
        '<text x="' + (pad.l - 7) + '" y="' + (gy + 3.5) +
          '" text-anchor="end" font-size="8.5" fill="#a9a394" font-family="ui-monospace, monospace">' +
          tick + "</text>"
      );
    }

    /* 140 / 90 参考虚线 */
    var refs = [
      { value: 140, color: "#5f8774" },
      { value: 90, color: "#bd8a45" }
    ];
    refs.forEach(function (ref) {
      var ry = y(ref.value);
      parts.push(
        '<line x1="' + pad.l + '" y1="' + ry + '" x2="' + (W - pad.r) + '" y2="' + ry +
          '" stroke="' + ref.color + '" stroke-width="1.3" stroke-dasharray="4 4" opacity="0.6"/>'
      );
      parts.push(
        '<text x="' + (pad.l - 7) + '" y="' + (ry + 3.5) +
          '" text-anchor="end" font-size="8.5" font-weight="600" fill="' + ref.color +
          '" font-family="ui-monospace, monospace">' + ref.value + "</text>"
      );
    });

    /* 高压面积 */
    var sysPoints = asc.map(function (record, index) {
      return x(index) + "," + y(Number(record.systolic));
    });
    var areaPath =
      "M " + x(0) + " " + bottom +
      " L " + asc.map(function (record, index) {
        return x(index) + " " + y(Number(record.systolic));
      }).join(" L ") +
      " L " + x(asc.length - 1) + " " + bottom + " Z";
    parts.push('<path d="' + areaPath + '" fill="url(#sysArea)"/>');

    var sysLine = sysPoints.join(" ");
    var diaPoints = asc.map(function (record, index) {
      return x(index) + "," + y(Number(record.diastolic));
    });
    var diaLine = diaPoints.join(" ");

    /* 白色描边打底，避免交叉时看不清 */
    parts.push(
      '<polyline points="' + sysLine + '" fill="none" stroke="#fffdf7" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>'
    );
    parts.push(
      '<polyline points="' + diaLine + '" fill="none" stroke="#fffdf7" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>'
    );
    parts.push(
      '<polyline points="' + sysLine + '" fill="none" stroke="#1f4a3d" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
    );
    parts.push(
      '<polyline points="' + diaLine + '" fill="none" stroke="#b3782f" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
    );

    /* 数据点与数值 */
    var showValues = asc.length <= 6;
    asc.forEach(function (record, index) {
      var cx = x(index);
      var sy = y(Number(record.systolic));
      var dy = y(Number(record.diastolic));
      parts.push(
        '<circle cx="' + cx + '" cy="' + sy + '" r="3.6" fill="#fffdf7" stroke="#1f4a3d" stroke-width="2"/>'
      );
      parts.push(
        '<circle cx="' + cx + '" cy="' + dy + '" r="3.6" fill="#fffdf7" stroke="#b3782f" stroke-width="2"/>'
      );
      if (showValues) {
        parts.push(
          '<text x="' + cx + '" y="' + (sy - 8) +
            '" text-anchor="middle" font-size="9.5" font-weight="600" fill="#1f4a3d" font-family="ui-monospace, monospace">' +
            esc(record.systolic) + "</text>"
        );
        parts.push(
          '<text x="' + cx + '" y="' + (dy + 14) +
            '" text-anchor="middle" font-size="9.5" font-weight="600" fill="#a9702a" font-family="ui-monospace, monospace">' +
            esc(record.diastolic) + "</text>"
        );
      }
    });

    /* 日期刻度 */
    var step = asc.length <= 6 ? 1 : Math.ceil(asc.length / 4);
    asc.forEach(function (record, index) {
      if (index % step !== 0 && index !== asc.length - 1) return;
      var anchor = index === 0 ? "start" : index === asc.length - 1 ? "end" : "middle";
      var label = (function () {
        var d = toDate(record.measuredAt);
        return d ? d.getMonth() + 1 + "/" + d.getDate() : "";
      })();
      parts.push(
        '<text x="' + x(index) + '" y="' + (H - 9) +
          '" text-anchor="' + anchor +
          '" font-size="8.5" fill="#a9a394" font-family="ui-monospace, monospace">' +
          esc(label) + "</text>"
      );
    });

    svg.innerHTML = parts.join("");

    var first = asc[0];
    var last = asc[asc.length - 1];
    var label = "高压和低压的变化折线图，共 " + asc.length + " 次记录";
    if (asc.length > 1) {
      label +=
        "，高压从 " + first.systolic + " 到 " + last.systolic +
        "，低压从 " + first.diastolic + " 到 " + last.diastolic;
    }
    svg.setAttribute("aria-label", label);
  }

  /* ------------------------------------------------------------------ *
   * 加载与保存
   * ------------------------------------------------------------------ */
  async function load(options) {
    var silent = !!(options && options.silent);
    if (!state.unlocked || state.loading || state.saving) return;
    state.loading = true;
    if (!silent) setSync("syncing");

    var startRev = state.rev;
    try {
      var data = await apiGet();
      if (state.rev !== startRev) return; /* 期间有本地写入，忽略这次结果 */

      if (data === null) {
        var payload = {
          version: 1,
          updatedAt: new Date().toISOString(),
          records: SEED
        };
        await apiPut(payload);
        state.records = SEED;
        state.updatedAt = payload.updatedAt;
      } else {
        state.records = Array.isArray(data.records) ? data.records : [];
        state.updatedAt = data.updatedAt || "";
      }

      setSync("ok");
      render();
    } catch (error) {
      if (state.records === null) {
        state.records = [];
        render();
      }
      if (!silent) {
        setSync("error");
        toast("暂时没连上云端，请检查网络后重试");
      }
    } finally {
      state.loading = false;
    }
  }

  async function save(nextRecords, successMessage) {
    if (!state.unlocked || state.saving) return;
    state.saving = true;
    setSync("syncing");
    var payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      records: nextRecords
    };
    try {
      await apiPut(payload);
      state.rev += 1;
      state.records = nextRecords;
      state.updatedAt = payload.updatedAt;
      setSync("ok");
      render();
      toast(successMessage);
    } catch (error) {
      setSync("error");
      toast("没保存上，检查一下网络再试一次");
      throw error;
    } finally {
      state.saving = false;
    }
  }

  /* ------------------------------------------------------------------ *
   * 表单
   * ------------------------------------------------------------------ */
  function showFormError(message) {
    els.formError.textContent = message;
    els.formError.hidden = false;
  }

  function clearFormError() {
    els.formError.hidden = true;
    els.formError.textContent = "";
  }

  function setBusy(busy) {
    els.submitBtn.disabled = busy;
    els.submitBtn.textContent = busy ? "保存中…" : "＋ 记这一次";
  }

  function resetForm() {
    els.measuredAt.value = localInputValue(new Date());
    els.systolic.value = "";
    els.diastolic.value = "";
    els.heartRate.value = "";
    els.note.value = "";
    state.tookMedication = true;
    syncMedicationButtons();
    clearFormError();
  }

  function syncMedicationButtons() {
    Array.prototype.forEach.call(els.medicationGroup.querySelectorAll("button"), function (button) {
      var active = (button.dataset.value === "yes") === state.tookMedication;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    clearFormError();

    if (state.records === null) {
      showFormError("还在读取云端的记录，稍等一下再保存。");
      return;
    }

    var measuredAt = els.measuredAt.value;
    var systolic = Number(els.systolic.value);
    var diastolic = Number(els.diastolic.value);
    var heartRateRaw = els.heartRate.value.trim();
    var heartRate = heartRateRaw === "" ? null : Number(heartRateRaw);
    var note = els.note.value.trim();

    if (!measuredAt) {
      showFormError("先选一下测量的日期和时间。");
      els.measuredAt.focus();
      return;
    }
    if (!Number.isFinite(systolic) || !Number.isInteger(systolic) || systolic < 60 || systolic > 260) {
      showFormError("高压请填 60 到 260 之间的整数。");
      els.systolic.focus();
      return;
    }
    if (!Number.isFinite(diastolic) || !Number.isInteger(diastolic) || diastolic < 30 || diastolic > 160) {
      showFormError("低压请填 30 到 160 之间的整数。");
      els.diastolic.focus();
      return;
    }
    if (systolic <= diastolic) {
      showFormError("高压通常要比低压高，再核对一下数字吧。");
      els.systolic.focus();
      return;
    }
    if (heartRate !== null && (!Number.isFinite(heartRate) || !Number.isInteger(heartRate) || heartRate < 30 || heartRate > 200)) {
      showFormError("心率请填 30 到 200 之间的整数，或者留空。");
      els.heartRate.focus();
      return;
    }

    var record = {
      id: "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      measuredAt: measuredAt,
      systolic: systolic,
      diastolic: diastolic,
      heartRate: heartRate,
      tookMedication: state.tookMedication,
      note: note
    };

    setBusy(true);
    try {
      await save([record].concat(state.records || []), "记下了，辛苦啦");
      resetForm();
      els.recentList.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      /* 保存失败时保留用户输入，方便重试 */
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(id) {
    if (!state.records) return;
    var target = state.records.filter(function (record) {
      return record.id === id;
    })[0];
    if (!target) return;

    var ok = window.confirm(
      "删除 " + dateLabel(target.measuredAt) + " 的记录？\n删除后，家人的其他设备也会同步删除。"
    );
    if (!ok) return;

    var next = state.records.filter(function (record) {
      return record.id !== id;
    });
    try {
      await save(next, "已删除这条记录");
    } catch (error) {
      /* 错误提示已在 save 中给出 */
    }
  }

  /* ------------------------------------------------------------------ *
   * 解锁与口令管理
   * ------------------------------------------------------------------ */
  function setLockBusy(busy, label) {
    els.passcodeInput.disabled = busy;
    els.unlockBtn.disabled = busy;
    els.unlockBtn.textContent = busy ? label || "验证中…" : "进入";
  }

  function showLockError(message) {
    els.lockError.textContent = message;
    els.lockError.hidden = false;
  }

  function clearLockError() {
    els.lockError.hidden = true;
    els.lockError.textContent = "";
  }

  function shakeLockCard() {
    els.unlockForm.classList.remove("is-shaking");
    void els.unlockForm.offsetWidth;
    els.unlockForm.classList.add("is-shaking");
  }

  function showLock(message) {
    state.unlocked = false;
    els.lockScreen.hidden = false;
    els.app.hidden = true;
    document.body.classList.add("is-locked");
    clearLockError();
    if (message) showLockError(message);
    setLockBusy(false);
    setTimeout(function () {
      els.passcodeInput.focus();
    }, 60);
  }

  function revealApp() {
    state.unlocked = true;
    els.lockScreen.hidden = true;
    els.app.hidden = false;
    document.body.classList.remove("is-locked");
    els.passcodeInput.value = "";
    clearLockError();
    setLockBusy(false);
  }

  function startRefreshTimer() {
    if (state.refreshTimer) return;
    state.refreshTimer = setInterval(function () {
      if (document.visibilityState === "visible" && !state.saving) {
        load({ silent: true });
      }
    }, REFRESH_MS);
  }

  async function afterUnlock() {
    revealApp();
    setSync("syncing");
    await load();
    startRefreshTimer();
  }

  async function handleUnlock(event) {
    event.preventDefault();
    clearLockError();

    var passcode = els.passcodeInput.value;
    if (!passcode) {
      showLockError("先输入家庭口令。");
      els.passcodeInput.focus();
      return;
    }

    setLockBusy(true, "验证中…");
    try {
      var boot = await fetchBootConfig();
      var result = await decryptConfig(boot, passcode);
      applyBootPayload(boot, result);
      writeSession(result.bits);
      await afterUnlock();
    } catch (error) {
      shakeLockCard();
      if (error.message === "BAD_PASSCODE") {
        showLockError("口令不对，再试一次。");
        els.passcodeInput.select();
      } else {
        showLockError("暂时没连上云端，稍后再试。");
      }
      setLockBusy(false);
    }
  }

  async function initAuth() {
    var session = readSession();
    if (!session) {
      showLock();
      return;
    }

    els.lockScreen.hidden = false;
    els.app.hidden = true;
    document.body.classList.add("is-locked");
    setLockBusy(true, "正在检查…");

    try {
      var boot = await fetchBootConfig();
      var result = await decryptConfig(boot, fromB64(session.key));
      applyBootPayload(boot, result);
      await afterUnlock();
    } catch (error) {
      if (error.message === "BAD_PASSCODE" || error.message === "BAD_CONFIG") {
        clearSession();
        showLock("这台设备记住的口令已失效，请重新输入。");
      } else {
        showLock("暂时没连上云端，请检查网络后重试。");
      }
    }
  }

  function openSettings() {
    clearChangeError();
    els.currentPass.value = "";
    els.newPass.value = "";
    els.newPass2.value = "";
    if (typeof els.settingsDialog.showModal === "function") {
      els.settingsDialog.showModal();
      setTimeout(function () {
        els.currentPass.focus();
      }, 60);
    }
  }

  function closeSettings() {
    if (typeof els.settingsDialog.close === "function") els.settingsDialog.close();
  }

  function showChangeError(message) {
    els.changeError.textContent = message;
    els.changeError.hidden = false;
  }

  function clearChangeError() {
    els.changeError.hidden = true;
    els.changeError.textContent = "";
  }

  async function handleChangePass(event) {
    event.preventDefault();
    clearChangeError();

    var current = els.currentPass.value;
    var next = els.newPass.value;
    var next2 = els.newPass2.value;

    if (!current) {
      showChangeError("先输入当前口令。");
      return;
    }
    if (next.length < 4) {
      showChangeError("新口令至少 4 位。");
      return;
    }
    if (next !== next2) {
      showChangeError("两次输入的新口令不一致。");
      return;
    }
    if (next === current) {
      showChangeError("新口令和当前口令一样，换一个吧。");
      return;
    }

    els.savePassBtn.disabled = true;
    els.savePassBtn.textContent = "保存中…";
    try {
      var checked = await decryptConfig(state.boot, current);
      var nextConfig = await encryptConfig(checked.payload, next);
      await putBootConfig(nextConfig);
      var nextResult = await decryptConfig(nextConfig, next);
      state.boot = nextConfig;
      state.bits = nextResult.bits;
      writeSession(nextResult.bits);
      closeSettings();
      toast("口令已更新，其他设备下次要用新口令");
    } catch (error) {
      if (error.message === "BAD_PASSCODE") {
        showChangeError("当前口令不对。");
      } else {
        showChangeError("没改成功，请检查网络后再试。");
      }
    } finally {
      els.savePassBtn.disabled = false;
      els.savePassBtn.textContent = "保存新口令";
    }
  }

  function handleLockNow() {
    clearSession();
    window.location.reload();
  }

  /* ------------------------------------------------------------------ *
   * 备份与恢复
   * ------------------------------------------------------------------ */
  function backupFileName() {
    var d = new Date();
    return "family-blood-pressure-backup-" +
      d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "-" +
      pad2(d.getHours()) + pad2(d.getMinutes()) + ".json";
  }

  function handleExport() {
    if (state.records === null) {
      toast("还在读取记录，稍等一下再导出");
      return;
    }
    var payload = {
      app: "family-blood-pressure",
      version: 1,
      exportedAt: new Date().toISOString(),
      recordCount: state.records.length,
      records: sortedAsc(state.records)
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = backupFileName();
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1500);
    toast("已导出 " + state.records.length + " 条记录");
  }

  function signatureOf(record) {
    return [
      record.measuredAt,
      Number(record.systolic),
      Number(record.diastolic),
      record.heartRate == null ? "" : Number(record.heartRate),
      record.note == null ? "" : String(record.note),
      record.tookMedication ? 1 : 0
    ].join("|");
  }

  function parseBackupText(text) {
    var data = JSON.parse(text);
    var list = Array.isArray(data) ? data : data && Array.isArray(data.records) ? data.records : null;
    if (!list) throw new Error("BAD_FILE");
    return list;
  }

  function normalizeImportRecord(raw) {
    if (!raw || typeof raw !== "object") return null;
    var measuredAt = typeof raw.measuredAt === "string" ? raw.measuredAt : "";
    if (!toDate(measuredAt)) return null;

    var systolic = Number(raw.systolic);
    var diastolic = Number(raw.diastolic);
    if (!Number.isInteger(systolic) || systolic < 60 || systolic > 260) return null;
    if (!Number.isInteger(diastolic) || diastolic < 30 || diastolic > 160) return null;
    if (systolic <= diastolic) return null;

    var heartRate = null;
    if (raw.heartRate !== null && raw.heartRate !== undefined && raw.heartRate !== "") {
      heartRate = Number(raw.heartRate);
      if (!Number.isInteger(heartRate) || heartRate < 30 || heartRate > 200) return null;
    }

    return {
      id: typeof raw.id === "string" && raw.id ? raw.id : "",
      measuredAt: measuredAt,
      systolic: systolic,
      diastolic: diastolic,
      heartRate: heartRate,
      tookMedication: !!raw.tookMedication,
      note: raw.note == null ? "" : String(raw.note).trim().slice(0, 40)
    };
  }

  function openImportPreview(rawList) {
    var existing = state.records || [];
    var usedIds = {};
    var seen = {};
    existing.forEach(function (record) {
      usedIds[record.id] = true;
      seen[signatureOf(record)] = true;
    });

    var newRecords = [];
    var duplicateCount = 0;
    var invalidCount = 0;

    rawList.forEach(function (raw) {
      var record = normalizeImportRecord(raw);
      if (!record) {
        invalidCount += 1;
        return;
      }
      var key = signatureOf(record);
      if (seen[key]) {
        duplicateCount += 1;
        return;
      }
      seen[key] = true;
      if (!record.id || usedIds[record.id]) {
        record.id = "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) + newRecords.length;
      }
      usedIds[record.id] = true;
      newRecords.push(record);
    });

    pendingImport = { records: newRecords };

    var summary = "文件里共 " + rawList.length + " 条记录：新增 " + newRecords.length + " 条";
    if (duplicateCount) summary += "，已存在 " + duplicateCount + " 条";
    if (invalidCount) summary += "，无法识别 " + invalidCount + " 条";
    summary += "。确认后只合并新增的记录，不会覆盖现有记录。";
    els.importSummary.textContent = summary;

    if (newRecords.length) {
      var rows = newRecords.slice(0, 5).map(function (record) {
        return (
          '<div class="import-row">' +
          '<span class="import-when">' + esc(shortDate(record.measuredAt)) + " " + esc(timeLabel(record.measuredAt)) + "</span>" +
          '<span class="import-bp">' + esc(record.systolic) + " / " + esc(record.diastolic) + "</span>" +
          '<span class="import-meta">' + esc(metaFor(record)) + "</span>" +
          "</div>"
        );
      });
      if (newRecords.length > 5) {
        rows.push('<p class="import-more">还有 ' + (newRecords.length - 5) + " 条…</p>");
      }
      els.importPreview.innerHTML = rows.join("");
    } else {
      els.importPreview.innerHTML = '<p class="import-empty">没有需要新增的记录。</p>';
    }

    els.confirmImportBtn.disabled = newRecords.length === 0;
    els.confirmImportBtn.textContent = newRecords.length ? "合并 " + newRecords.length + " 条" : "没有可导入的记录";

    if (!els.importDialog.open && typeof els.importDialog.showModal === "function") {
      els.importDialog.showModal();
    }
  }

  function handleImportClick() {
    if (state.records === null) {
      toast("还在读取记录，稍等一下再导入");
      return;
    }
    els.importFile.value = "";
    els.importFile.click();
  }

  function handleImportFile(event) {
    var file = event.target.files && event.target.files[0];
    if (!file) return;
    if (state.records === null) {
      toast("还在读取记录，稍等一下再导入");
      els.importFile.value = "";
      return;
    }

    var reader = new FileReader();
    reader.onload = function () {
      var list;
      try {
        list = parseBackupText(String(reader.result || ""));
      } catch (error) {
        toast("这个文件不是本页面的备份，换一个再试");
        els.importFile.value = "";
        return;
      }
      els.importFile.value = "";
      openImportPreview(list);
    };
    reader.onerror = function () {
      toast("没读取到这个文件，再试一次");
      els.importFile.value = "";
    };
    reader.readAsText(file);
  }

  function closeImport() {
    if (typeof els.importDialog.close === "function") els.importDialog.close();
  }

  async function handleImportConfirm(event) {
    event.preventDefault();
    if (!pendingImport || !pendingImport.records.length || state.saving) return;
    var adding = pendingImport.records;
    els.confirmImportBtn.disabled = true;
    els.confirmImportBtn.textContent = "导入中…";
    try {
      await save(adding.concat(state.records || []), "已导入 " + adding.length + " 条记录");
      pendingImport = null;
      closeImport();
    } catch (error) {
      els.confirmImportBtn.disabled = false;
      els.confirmImportBtn.textContent = "合并 " + adding.length + " 条";
    }
  }

  /* ------------------------------------------------------------------ *
   * 初始化
   * ------------------------------------------------------------------ */
  function bindEvents() {
    els.recordForm.addEventListener("submit", handleSubmit);
    els.unlockForm.addEventListener("submit", handleUnlock);
    els.changePassForm.addEventListener("submit", handleChangePass);
    els.lockNowBtn.addEventListener("click", handleLockNow);
    els.changePassBtn.addEventListener("click", openSettings);
    els.cancelChangeBtn.addEventListener("click", closeSettings);
    els.settingsDialog.addEventListener("click", function (event) {
      if (event.target === els.settingsDialog) closeSettings();
    });

    els.exportBtn.addEventListener("click", handleExport);
    els.importBtn.addEventListener("click", handleImportClick);
    els.importFile.addEventListener("change", handleImportFile);
    els.importForm.addEventListener("submit", handleImportConfirm);
    els.cancelImportBtn.addEventListener("click", closeImport);
    els.importDialog.addEventListener("click", function (event) {
      if (event.target === els.importDialog) closeImport();
    });

    els.medicationGroup.addEventListener("click", function (event) {
      var button = event.target.closest("button[data-value]");
      if (!button) return;
      state.tookMedication = button.dataset.value === "yes";
      syncMedicationButtons();
    });

    [els.recentList, els.allList].forEach(function (container) {
      container.addEventListener("click", function (event) {
        var button = event.target.closest(".delete-btn");
        if (!button) return;
        handleDelete(button.dataset.id);
      });
    });

    els.sync.addEventListener("click", function () {
      if (els.sync.dataset.state === "error") load();
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && state.unlocked && !state.saving) {
        load({ silent: true });
      }
    });

    window.addEventListener("online", function () {
      if (state.unlocked) load({ silent: true });
    });
  }

  function init() {
    els = {
      app: $("app"),
      lockScreen: $("lockScreen"),
      unlockForm: $("unlockForm"),
      passcodeInput: $("passcodeInput"),
      unlockBtn: $("unlockBtn"),
      lockError: $("lockError"),
      lockSub: $("lockSub"),
      settingsDialog: $("settingsDialog"),
      changePassForm: $("changePassForm"),
      currentPass: $("currentPass"),
      newPass: $("newPass"),
      newPass2: $("newPass2"),
      changeError: $("changeError"),
      savePassBtn: $("savePassBtn"),
      cancelChangeBtn: $("cancelChangeBtn"),
      changePassBtn: $("changePassBtn"),
      lockNowBtn: $("lockNowBtn"),
      sync: $("syncState"),
      syncText: $("syncText"),
      todayLine: $("todayLine"),
      recordTotal: $("recordTotal"),
      recentList: $("recentList"),
      trendChart: $("trendChart"),
      chartEmpty: $("chartEmpty"),
      dailyQuote: $("dailyQuote"),
      allList: $("allList"),
      allCount: $("allCount"),
      recordForm: $("recordForm"),
      measuredAt: $("measuredAt"),
      systolic: $("systolic"),
      diastolic: $("diastolic"),
      heartRate: $("heartRate"),
      note: $("note"),
      medicationGroup: $("medicationGroup"),
      formError: $("formError"),
      submitBtn: $("submitBtn"),
      exportBtn: $("exportBtn"),
      importBtn: $("importBtn"),
      importFile: $("importFile"),
      importDialog: $("importDialog"),
      importForm: $("importForm"),
      importSummary: $("importSummary"),
      importPreview: $("importPreview"),
      confirmImportBtn: $("confirmImportBtn"),
      cancelImportBtn: $("cancelImportBtn"),
      toast: $("toast")
    };

    els.todayLine.textContent = todayLine();
    els.dailyQuote.textContent = quoteForToday();
    els.measuredAt.value = localInputValue(new Date());
    syncMedicationButtons();
    bindEvents();

    els.app.hidden = true;
    els.lockScreen.hidden = false;
    document.body.classList.add("is-locked");
    initAuth();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
