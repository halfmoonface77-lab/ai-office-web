/* AI 비서실 · 프론트엔드 로직
 * - Google 로그인 게이트(GSI) -> 릴레이 서버에서 24시간 세션 토큰 발급
 * - 세션 토큰은 sessionStorage 에만 보관. 401 응답이면 즉시 로그아웃 화면으로.
 * - 탭1 비서실 지시: 25초 폴링, 새 답변 표시 즉시 /replies/ack
 * - 탭2 에이전트 채팅방: 28초 피드 동기화, 정리/되돌리기(이 화면 전용)
 * 여기에는 어떤 비밀값도 두지 않는다. config.js 의 공개 값 2개만 쓴다.
 */
(function () {
  "use strict";

  var CFG = window.AI_OFFICE_CONFIG || {};
  var RELAY_URL = String(CFG.RELAY_URL || "").replace(/\/+$/, "");
  var CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || "");

  var SESSION_KEY = "ai_office_session";
  var EMAIL_KEY = "ai_office_email";
  var TURNS_KEY = "ai_office_meeting_turns";
  var MODE_KEY = "ai_office_mode";
  var TARGET_KEY = "ai_office_target";

  var DESK_POLL_MS = 25000;
  var ROOM_POLL_MS = 28000;
  var MEETING_RE = /^\[자동 회의\s+(\d+)\/(\d+)\]\s*([\s\S]*)$/;

  var NAMES = { mine: "나", pickle: "피클 AI", muse: "메타 뮤즈" };
  var AVATARS = { mine: "🙋", pickle: "🥒", muse: "🎧" };
  var TARGET_LABEL = { "agent-room": "메타 뮤즈", pickle: "피클 AI" };

  var el = function (id) {
    return document.getElementById(id);
  };

  var state = {
    token: sessionStorage.getItem(SESSION_KEY) || "",
    email: sessionStorage.getItem(EMAIL_KEY) || "",
    tab: "desk",
    target: sessionStorage.getItem(TARGET_KEY) || "agent-room",
    mode: sessionStorage.getItem(MODE_KEY) || "once",
    meetingTurns: Number(sessionStorage.getItem(TURNS_KEY)) || 4,
    items: [],
    acked: new Set(),
    lastSync: null,
    timer: null,
    sending: false,
    tidied: false,
    quicks: [],
    started: false,
  };

  // ------------------------------------------------------------------ 유틸
  function toast(message, ms) {
    var node = el("toast");
    if (!node) return;
    node.textContent = message;
    node.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () {
      node.classList.add("hidden");
    }, ms || 2600);
  }

  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
    } catch (e) {
      return d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0");
    }
  }

  function fmtClock(date) {
    if (!date) return "";
    try {
      return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch (e) {
      return "";
    }
  }

  function configReady() {
    return (
      RELAY_URL.indexOf("YOUR-") === -1 &&
      RELAY_URL.indexOf("http") === 0 &&
      CLIENT_ID.indexOf("YOUR_GOOGLE_CLIENT_ID") === -1 &&
      CLIENT_ID.length > 10
    );
  }

  // ------------------------------------------------------------------ 화면 전환
  function showLogin(note, warn) {
    el("app-view").classList.add("hidden");
    el("login-view").classList.remove("hidden");
    var noteNode = el("gate-note");
    if (note) {
      noteNode.textContent = note;
      noteNode.classList.toggle("warn", !!warn);
    }
  }

  function showApp() {
    el("login-view").classList.add("hidden");
    el("app-view").classList.remove("hidden");
    el("user-email").textContent = state.email || "";
    applyModeUI();
    applyTargetUI();
    switchTab("desk", true);
  }

  function logout(note) {
    stopTimers();
    state.quicks.forEach(clearTimeout);
    state.quicks = [];
    state.token = "";
    state.email = "";
    state.items = [];
    state.acked = new Set();
    state.lastSync = null;
    state.started = false;
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
    try {
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
    } catch (e) {
      /* noop */
    }
    el("desk-chat").innerHTML = "";
    el("room-chat").innerHTML = "";
    setStatus("대기 중", false);
    showLogin(note || "로그인이 필요합니다. Google 계정으로 로그인하세요.", false);
    initGoogle();
  }

  // ------------------------------------------------------------------ 인증
  function initGoogle() {
    var slot = el("gsi-button");
    if (!configReady()) {
      slot.innerHTML = "";
      el(
        "gate-note"
      ).textContent = "config.js 의 GOOGLE_CLIENT_ID 와 RELAY_URL 을 먼저 채워 주세요. (비밀값은 넣지 않습니다)";
      el("gate-note").classList.add("warn");
      return;
    }
    if (!(window.google && google.accounts && google.accounts.id)) {
      // GSI 스크립트가 아직이거나 차단된 경우 잠시 후 재시도
      if (!initGoogle._tries) initGoogle._tries = 0;
      if (initGoogle._tries++ < 20) {
        setTimeout(initGoogle, 400);
      } else {
        el("gate-note").textContent =
          "Google 로그인 스크립트를 불러오지 못했습니다. 새로고침하거나 광고 차단을 확인해 주세요.";
        el("gate-note").classList.add("warn");
      }
      return;
    }
    initGoogle._tries = 0;
    google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: "popup",
    });
    slot.innerHTML = "";
    google.accounts.id.renderButton(slot, {
      type: "standard",
      theme: "filled_black",
      size: "large",
      shape: "pill",
      text: "signin_with",
      logo_alignment: "left",
      locale: "ko",
      width: 260,
    });
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) {
      toast("Google 로그인 응답이 비어 있습니다.");
      return;
    }
    fetch(RELAY_URL + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: response.credential }),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (res.status === 403) throw new Error("허용되지 않은 계정입니다. ALLOWED_EMAILS 를 확인하세요.");
            if (!res.ok) throw new Error(data.detail || "로그인 실패 (" + res.status + ")");
            return data;
          });
      })
      .then(function (data) {
        state.token = data.token;
        state.email = data.email || "";
        sessionStorage.setItem(SESSION_KEY, data.token);
        sessionStorage.setItem(EMAIL_KEY, state.email);
        state.started = false;
        showApp();
        refreshFeed();
        toast("로그인되었습니다 · " + state.email);
      })
      .catch(function (error) {
        showLogin(error.message || "로그인에 실패했습니다.", true);
      });
  }

  // ------------------------------------------------------------------ API
  function api(path, options) {
    var opts = options || {};
    var headers = { "Content-Type": "application/json" };
    if (opts.auth !== false) headers.Authorization = "Bearer " + state.token;
    return fetch(RELAY_URL + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (res) {
      if (res.status === 401) {
        logout("로그인이 만료되었습니다. 다시 로그인해 주세요.");
        throw new Error("unauthorized");
      }
      if (res.status === 429) {
        var retry = res.headers.get("Retry-After") || "";
        throw new Error("요청이 너무 잦습니다" + (retry ? " · " + retry + "초 뒤에 다시 시도해 주세요" : ""));
      }
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (!res.ok) {
            var error = new Error(data.detail || "요청 실패 (" + res.status + ")");
            error.status = res.status;
            throw error;
          }
          return data;
        });
    });
  }

  function noteNetworkError(error) {
    if (!error || error.message === "unauthorized") return;
    if (error instanceof TypeError) {
      toast("서버에 연결하지 못했습니다. 무료 플랜은 첫 요청에 30초 넘게 걸릴 수 있어요.", 4000);
    } else {
      toast(error.message, 3200);
    }
  }

  // ------------------------------------------------------------------ 피드
  function refreshFeed(options) {
    var opts = options || {};
    if (!state.token) return Promise.resolve();
    return api("/api/agent-chat/feed?limit=100")
      .then(function (data) {
        state.items = Array.isArray(data.items) ? data.items : [];
        state.lastSync = new Date();
        renderAll();
        if (opts.ack !== false) ackVisible();
        updateStatus();
      })
      .catch(noteNetworkError);
  }

  function ackVisible() {
    var ids = state.items
      .filter(function (item) {
        return item.status === "done" && !item.acked && !state.acked.has(item.id);
      })
      .map(function (item) {
        return item.id;
      });
    if (!ids.length) return;
    ids.forEach(function (id) {
      state.acked.add(id);
    });
    api("/api/muse-chat/replies/ack", { method: "POST", body: { ids: ids } })
      .then(function () {
        state.items = state.items.map(function (item) {
          return ids.indexOf(item.id) >= 0 ? Object.assign({}, item, { acked: true }) : item;
        });
        updateStatus();
      })
      .catch(function (error) {
        ids.forEach(function (id) {
          state.acked.delete(id);
        });
        noteNetworkError(error);
      });
  }

  // ------------------------------------------------------------------ 렌더
  function labelFor(who) {
    return NAMES[who] || NAMES.muse;
  }

  function speakerFor(item) {
    if (item.source === "pickle") return "pickle";
    if (item.source === "agent-room") return "muse";
    return "muse"; // web 으로 들어온 답변은 뮤즈가 답한다
  }

  function bubbleRow(spec) {
    var row = document.createElement("div");
    row.className = "row " + spec.who;

    var avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = AVATARS[spec.who] || AVATARS.muse;

    var body = document.createElement("div");
    body.className = "body";

    var name = document.createElement("div");
    name.className = "name";
    var nameText = document.createElement("span");
    nameText.textContent = labelFor(spec.who);
    name.appendChild(nameText);
    if (spec.badge) {
      var badge = document.createElement("span");
      badge.className = "turn-badge";
      badge.textContent = spec.badge;
      name.appendChild(badge);
    }
    body.appendChild(name);

    var bubble = document.createElement("div");
    bubble.className = "bubble";
    if (spec.typing) {
      bubble.className += " typing";
      for (var i = 0; i < 3; i += 1) bubble.appendChild(document.createElement("i"));
    } else {
      bubble.textContent = spec.text || "";
    }
    body.appendChild(bubble);

    if (spec.time) {
      var time = document.createElement("div");
      time.className = "time";
      time.textContent = fmtTime(spec.time);
      body.appendChild(time);
    }

    row.appendChild(avatar);
    row.appendChild(body);
    return row;
  }

  function ribbon(text, extraClass) {
    var node = document.createElement("div");
    node.className = "ribbon" + (extraClass ? " " + extraClass : "");
    node.textContent = text;
    return node;
  }

  function buildItemNodes(item) {
    var nodes = [];
    var match = MEETING_RE.exec(item.message || "");
    var who = speakerFor(item);

    if (match) {
      var turn = Number(match[1]);
      var max = Number(match[2]);
      var body = (match[3] || "").replace(/^주제:\s*/, "").replace(/\n*\[직전 답변\][\s\S]*$/, "").trim();
      var badge = turn + "/" + max;

      if (turn === 1) {
        // 1턴 머리말은 떼고 주제 원문만 표시
        nodes.push(bubbleRow({ who: who, badge: badge, text: body, time: item.created_at }));
      } else {
        // 2턴 이후 중계문은 가운데 한 줄 배지로 접어서
        nodes.push(ribbon("🤝 회의 " + turn + "/" + max + " · " + labelFor(who) + "에게 전달 중"));
      }

      if (item.reply) {
        nodes.push(bubbleRow({ who: who, badge: badge, text: item.reply, time: item.replied_at }));
      } else if (turn === 1) {
        nodes.push(bubbleRow({ who: who, badge: badge, typing: true }));
      }

      if (item.status === "done" && turn >= max) {
        nodes.push(ribbon("🏁 회의 " + max + "/" + max + " 종료", "done"));
      }
      return nodes;
    }

    // 1회 질문: 내 지시(오른쪽 노랑) + 답변(왼쪽)
    nodes.push(bubbleRow({ who: "mine", text: item.message, time: item.created_at }));
    if (item.reply) {
      nodes.push(bubbleRow({ who: who, text: item.reply, time: item.replied_at }));
    } else {
      nodes.push(bubbleRow({ who: who, typing: true }));
    }
    return nodes;
  }

  function renderInto(container, items, emptyHtml) {
    var nearBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    container.innerHTML = "";

    if (!items.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = emptyHtml;
      container.appendChild(empty);
      return;
    }

    var visible = items;
    if (container.id === "room-chat" && state.tidied && items.length > 10) {
      visible = items.slice(-10);
      container.appendChild(ribbon("🃏 이전 " + (items.length - visible.length) + "개 접힘 · 되돌리기로 펼치기"));
    }

    visible.forEach(function (item) {
      buildItemNodes(item).forEach(function (node) {
        container.appendChild(node);
      });
    });

    if (nearBottom) container.scrollTop = container.scrollHeight;
  }

  function emptyText() {
    if (state.mode === "meeting") {
      return (
        "<strong>🤝 자동 회의 " +
        state.meetingTurns +
        "턴</strong>아래에 주제를 보내면 뮤즈가 먼저 답하고, 피클 AI와 " +
        state.meetingTurns +
        "턴 동안 번갈아 답합니다."
      );
    }
    return (
      "<strong>💬 1회 질문</strong>아래에 지시를 보내면 " +
      TARGET_LABEL[state.target] +
      "가 한 번 답합니다."
    );
  }

  function renderAll() {
    renderInto(el("desk-chat"), state.items, emptyText());
    renderInto(el("room-chat"), state.items, emptyText());
    var pending = state.items.filter(function (item) {
      return item.status === "pending";
    }).length;
    el("room-sync").textContent =
      (state.lastSync ? "동기화 " + fmtClock(state.lastSync) : "동기화 대기") +
      " · " +
      state.items.length +
      "건" +
      (pending ? " · 대기 " + pending : "");
  }

  function updateStatus() {
    var pending = state.items.filter(function (item) {
      return item.status === "pending";
    });
    if (pending.length) {
      setStatus("다음 답변을 기다려요" + (pending.length > 1 ? " · " + pending.length + "건" : ""), true);
    } else if (state.lastSync) {
      setStatus("마지막 동기화 " + fmtClock(state.lastSync), false);
    } else {
      setStatus("대기 중", false);
    }
  }

  function setStatus(text, waiting) {
    var node = el("status-line");
    node.textContent = text;
    node.classList.toggle("waiting", !!waiting);
  }

  // ------------------------------------------------------------------ 탭 / 모드
  function stopTimers() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function startPolling() {
    stopTimers();
    var interval = state.tab === "room" ? ROOM_POLL_MS : DESK_POLL_MS;
    state.timer = setInterval(function () {
      if (document.hidden) return;
      refreshFeed();
    }, interval);
  }

  function switchTab(tab, silent) {
    state.tab = tab;
    el("tab-btn-desk").classList.toggle("active", tab === "desk");
    el("tab-btn-room").classList.toggle("active", tab === "room");
    el("panel-desk").classList.toggle("hidden", tab !== "desk");
    el("panel-room").classList.toggle("hidden", tab !== "room");
    el("composer").classList.toggle("hidden", tab !== "desk");
    startPolling();
    if (!silent && state.token) refreshFeed();
  }

  function applyModeUI() {
    var meeting = state.mode === "meeting";
    el("mode-once").classList.toggle("active", !meeting);
    el("mode-meeting").classList.toggle("active", meeting);
    el("turn-pills").classList.toggle("hidden", !meeting);
    Array.prototype.forEach.call(el("turn-pills").children, function (btn) {
      btn.classList.toggle("active", Number(btn.dataset.turns) === state.meetingTurns);
    });
    var input = el("message-input");
    input.placeholder = meeting
      ? state.meetingTurns + "턴 회의 주제를 입력하세요"
      : TARGET_LABEL[state.target] + "에게 지시할 내용을 입력하세요";
    el("turn-hint").textContent = meeting
      ? "자동 회의 · " + state.meetingTurns + "턴 (뮤즈 ↔ 피클)"
      : "1회 질문 · " + TARGET_LABEL[state.target];
    if (state.token) renderAll();
  }

  function applyTargetUI() {
    Array.prototype.forEach.call(el("target-seg").children, function (btn) {
      btn.classList.toggle("active", btn.dataset.target === state.target);
    });
    if (state.mode !== "meeting") {
      el("message-input").placeholder = TARGET_LABEL[state.target] + "에게 지시할 내용을 입력하세요";
      el("turn-hint").textContent = "1회 질문 · " + TARGET_LABEL[state.target];
    }
  }

  // ------------------------------------------------------------------ 전송
  function send() {
    var input = el("message-input");
    var text = (input.value || "").trim();
    if (!text || state.sending || !state.token) return;

    var meeting = state.mode === "meeting";
    var body = {
      message: text,
      meeting_turns: meeting ? state.meetingTurns : 1,
      source: meeting ? "web" : state.target,
    };

    state.sending = true;
    el("send-btn").disabled = true;
    el("send-btn").textContent = "전송 중";

    api("/api/muse-chat/send", { method: "POST", body: body })
      .then(function () {
        input.value = "";
        autoGrow();
        if (meeting) {
          toast("🤝 자동 회의 " + state.meetingTurns + "턴을 시작했습니다");
        }
        return refreshFeed();
      })
      .then(function () {
        // 렌더 직후 바로 보이도록 몇 번 더 당겨 온다 (무료 플랜 기동 대비)
        [3000, 9000, 18000].forEach(function (delay) {
          state.quicks.push(
            setTimeout(function () {
              if (state.token) refreshFeed();
            }, delay)
          );
        });
      })
      .catch(noteNetworkError)
      .then(function () {
        state.sending = false;
        el("send-btn").disabled = false;
        el("send-btn").textContent = "보내기";
      });
  }

  function autoGrow() {
    var input = el("message-input");
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
  }

  // ------------------------------------------------------------------ 이벤트
  function bind() {
    el("logout-btn").addEventListener("click", function () {
      logout("로그아웃되었습니다.");
    });

    el("tab-btn-desk").addEventListener("click", function () {
      switchTab("desk");
    });
    el("tab-btn-room").addEventListener("click", function () {
      switchTab("room");
    });

    el("target-seg").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-target]");
      if (!btn) return;
      state.target = btn.dataset.target;
      sessionStorage.setItem(TARGET_KEY, state.target);
      applyTargetUI();
    });

    el("mode-toggle").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-mode]");
      if (!btn) return;
      state.mode = btn.dataset.mode === "meeting" ? "meeting" : "once";
      sessionStorage.setItem(MODE_KEY, state.mode);
      applyModeUI();
    });

    el("turn-pills").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-turns]");
      if (!btn) return;
      state.meetingTurns = Number(btn.dataset.turns) || 4;
      sessionStorage.setItem(TURNS_KEY, String(state.meetingTurns));
      applyModeUI();
    });

    el("send-btn").addEventListener("click", send);

    el("message-input").addEventListener("input", autoGrow);
    el("message-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send();
      }
    });

    el("tidy-btn").addEventListener("click", function () {
      state.tidied = true;
      el("tidy-btn").classList.add("hidden");
      el("undo-btn").classList.remove("hidden");
      renderAll();
      toast("오래된 대화를 접었습니다. 되돌리기로 펼칠 수 있어요.");
    });

    el("undo-btn").addEventListener("click", function () {
      state.tidied = false;
      el("undo-btn").classList.add("hidden");
      el("tidy-btn").classList.remove("hidden");
      renderAll();
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && state.token) refreshFeed();
    });
  }

  // ------------------------------------------------------------------ 부팅
  function boot() {
    bind();
    if (state.token) {
      showApp();
      refreshFeed();
    } else {
      showLogin("허용된 Google 계정으로 로그인하세요.", false);
      initGoogle();
    }
    window.addEventListener("online", function () {
      if (state.token) refreshFeed();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
