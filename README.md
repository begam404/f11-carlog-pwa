# F11 525d xDrive 차계부·교환주기·OBD PWA

2013 BMW F11 525d xDrive (`N47D20T1 / DDE731`) 전용 **빌드 단계 없는(Zero-Build) 모바일 PWA**입니다.
> 차량번호·VIN·Google Apps Script API 토큰은 저장소에 포함하지 않고 앱 내 **⚙ 설정**(로컬 기기)에서만 입력합니다.

- **핵심 구성**:
  1. `index.html` — 4탭 모바일 PWA (`주유·연비·유가` / `홈·할 일` / `교환주기·리콜` / `OBD 스캔`)
  2. `probe.html` — 0단계 **1분 실차 OBD 프로브** (읽기 전용 안전 스윕, `ATCEA` 및 실차 DID 응답 JSON 추출)
  3. `gas/Code.gs` — Google Sheets 4탭 ↔ Apps Script Web App API (`LockService`, 토큰 인증, `tx_id` 멱등성)
  4. `tests/verify.html` — 연비 보정식·교환주기 규칙·OBD/UDS 디코더 브라우저 단위 테스트

## 1. Google Sheets & Apps Script 배포
1. 새 Google 스프레드시트를 만들고 **확장 프로그램 → Apps Script** 열기
2. [`gas/Code.gs`](./gas/Code.gs) 내용을 붙여넣기
3. **프로젝트 설정 → 스크립트 속성**에 `API_TOKEN` 추가 (임의의 긴 랜덤 문자열)
4. 에디터에서 `setupSheets` 함수를 1회 실행해 4개 탭(`기록`, `교환주기`, `리콜`, `OBD스캔`) 생성
5. **배포 → 새 배포 → 웹 앱** 선택:
   - 실행 주체: **나**
   - 액세스 권한: **모든 사용자**
6. 발급된 `https://script.google.com/macros/s/.../exec` URL을 복사

## 2. 정적 PWA 호스팅 (HTTPS 필수)
Web Bluetooth 및 Service Worker는 `https://` 환경이 필요합니다.
- **Cloudflare Pages (Private 레포 권장)**: 무료로 비공개 GitHub 레포 연결 가능, 빌드 명령어 비움 / 출력 디렉터리 `.` 설정.
- **GitHub Pages (Public 레포)**: `f11-carlog-pwa/` 폴더를 그대로 배포.
- Android Chrome에서 URL 접속 → 메뉴 → **홈 화면에 추가**로 설치하세요.

## 3. 기존 데이터 가져오기 (CSV / JSON)
1. PWA 우상단 **⚙ 설정** → GAS URL과 `API_TOKEN` 입력 후 저장
2. **초기 데이터 가져오기 (CSV / JSON)**에서 기존에 내보낸 기록 파일 선택
3. 미리보기 건수와 총합 금액을 확인한 후 **가져오기 확정**
   - 시트가 연결된 상태면 `bulk_import`로 Google Sheets에도 중복 없이 적재됩니다.

## 4. 실차 OBD 스캔 및 MOST2-LIVE 공존 주의사항

MOST2-LIVE와 Vgate 등 외부 스캐너는 BMW 테스터 주소 `0x6F1`을 공유할 수 있습니다. 정차 상태에서 HU 진단을 먼저 일시정지하고 외부 스캔을 시작하세요.

1. ENET에 연결한 PC에서 `py C:\nbt-work\nbt-f11-diag\tools\most_trial.py probe-pause`를 실행합니다. HU에서 일시정지를 확인한 뒤 Vgate를 연결하세요.
2. `probe.html`에서 확인란을 선택하고 스윕을 실행합니다. 스윕을 마치면 BLE 연결을 해제하며, 로그는 JSON으로 내려받을 수 있습니다.
3. Vgate를 분리한 뒤 즐겨찾기 8번을 누릅니다. HU가 일시정지를 해제하고 MOST2를 다시 시작합니다. ENET에서 `probe-resume`으로 같은 재개 요청을 보낼 수 있습니다.

자동 주행요약은 HU의 `trips/pending/`에 저장합니다. `scripts/Sync-NbtTrips.ps1`이 ENET SSH로 회수해 기존 `append_obd` API에 전송합니다. 무선 Android Auto 동글을 통한 폰 직접 회수는 지원하지 않습니다.

## 5. 부분주유 연비 보정식
- 표준 탱크 용량: **70L** (설정에서 변경 가능)
- 공식:
  `구간 소비량 = 이번 주유량 + (직전 주유후% - 이번 주유후%) × 탱크용량 / 100`
- 주행거리가 비어 있거나(`null`) `0` 이하인 경우 구간 체인을 자동 단절해 이상치 스파이크를 방지합니다.
