# AI 비서실 웹 (ai-office-web)

GitHub Pages(Public)에 올리는 정적 프론트엔드. 빌드 없이 그대로 서빙한다.

## 파일

| 파일 | 역할 |
| --- | --- |
| `index.html` | 로그인 게이트 + 탭 2개 + 입력창 |
| `app.js` | GSI 로그인, 폴링(25초/28초), 말풍선 렌더, ack |
| `style.css` | 3인 말풍선, 390px 모바일 대응 |
| `config.js` | **공개 값 2개만** 넣는 곳 |

## 설정 (`config.js`)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "....apps.googleusercontent.com", // Google OAuth 웹 클라이언트 ID (공개 값)
  RELAY_URL: "https://ai-office-relay.onrender.com",  // Render 주소
};
```

비밀값(릴레이 키·세션 시크릿)은 절대 이 폴더에 넣지 않는다. 프론트엔드는 세션 토큰만 `sessionStorage`에 보관하고, 서버가 `401`을 주면 즉시 로그아웃 화면으로 돌아간다.

## 동작

- **비서실 지시 탭**: 대상(메타 뮤즈 / 피클 AI) 선택 → 1회 질문 전송, 25초 폴링, 새 답변이 화면에 뜨면 즉시 `/api/muse-chat/replies/ack`.
- **에이전트 채팅방 탭**: 28초마다 `/api/agent-chat/feed` 동기화, 말풍선 대화, `정리`/`되돌리기` 버튼(이 화면 전용).
- **말풍선**: 나(오른쪽 `#FEE500`) / 피클 AI(왼쪽 민트) / 메타 뮤즈(왼쪽 연보라). 아바타·이름표·말풍선 분리.
- **자동 회의**: 1턴은 머리말을 떼고 주제 원문만, 2턴 이후 중계문은 `🤝 회의 2/4 · 피클 AI에게 전달 중` 가운데 배지로 접어 표시. 마지막 턴 뒤 `🏁 회의 4/4 종료`.
- **입력창 위 토글**: `💬 1회 질문` / `🤝 자동 회의`, 회의를 켜면 `4턴/6턴/8턴` 알약(기본 4턴). 선택은 `sessionStorage`(`ai_office_meeting_turns`)에 저장.

## GitHub Pages 배포 (다음 단계)

1. 이 폴더를 Public 저장소 `ai-office-web`으로 푸시한다.
2. Settings → Pages → Source: `Deploy from a branch` → `main` / `/ (root)`.
3. 발급된 주소(`https://<계정>.github.io/ai-office-web/`)를 릴레이의 `ALLOWED_ORIGINS`에 넣는다.
4. Google Cloud OAuth 클라이언트의 **승인된 JavaScript 원본**에 같은 주소를 추가한다.
