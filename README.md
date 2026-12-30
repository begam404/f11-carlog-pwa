# F11 525d xDrive 차계부·교환주기·OBD PWA

2013 BMW F11 525d xDrive (`N47D20T1 / DDE731`) 전용 **빌드 단계 없는(Zero-Build) 모바일 PWA**입니다.
> 차량번호·VIN·Google Apps Script API 토큰은 저장소에 포함하지 않고 앱 내 **⚙ 설정**(로컬 기기)에서만 입력합니다.

- **핵심 구성**:
  1. `index.html` — 4탭 모바일 PWA (`홈`(주유·연비·유가) / `할 일` / `교환주기·리콜` / `OBD 스캔`)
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

### iDrive QR 회수 (F11QR v1/v2)
- HU_NBT 화면의 주행요약 QR(`F11:1:<BASE45>` v1 / `F11:2:<BASE45>` v2, RFC 9285 Base45)을 PWA **OBD 탭 → 「iDrive QR 스캔」**에서 후면 카메라로 스캔합니다.
- 카메라가 어려우면 같은 카드(또는 스캔 모달)의 **「사진첩에서 불러오기」**로 iDrive 화면 캡처·사진(JPG·PNG 등)을 골라 해독합니다 — BarcodeDetector(있으면) → 로컬 jsQR 다중 시도(전체 축소 1600/1024/640 + 중앙 정사각 크롭 60%/30%, `inversionAttempts: 'attemptBoth'`, EXIF 회전 반영). 해독된 텍스트는 카메라 스캔과 같은 F11QR v1 검증·다중 페이지 수집기·`qr_trips` 회수함 경로로 들어갑니다.
- 프레임: 12B 헤더(`magic "F1"`, version 1, frame_flags, `batch_id` u32 LE, `page_idx`, `page_cnt` 1..64, `trip_cnt` 1..16, reserved 0) + 독립 페이지 payload + 4B IEEE CRC32 LE. 레코드는 `uvarint`/ZigZag `svarint` + 32-bit presence bitmap(bit0..25, bit26..31=0).
- `js/qr-codec.js` (코덱) · `js/qr-scanner.js` (카메라/BarcodeDetector → 로컬 `js/vendor/jsqr.js` Apache-2.0 폴백, 다중 페이지 수집기) · IndexedDB v2 `qr_trips` 회수함(`RECEIVED`/`QUEUED`/`UPLOADED`/`DUPLICATE`/`FAILED`).
- 복원 시 `scanned_at=""` 결측 보존(표시만 `시각 미기록`), `timestamp` 별칭 미생성. 업로드는 `append_obd` + `tx_id` 멱등성(서버 `deduped` → `DUPLICATE`). 주행요약 JSON 파일 가져오기(`#tripJsonFile`)도 같은 계약: `timestamp` 결측은 빈 문자열 유지.
- **v20 `odometer_km` 계약 오픈**: QR v1/v2 디코더·복원(`buildObdPayloadFromTrip`, `tripToLocalObdRow_`)과 주행요약 JSON 가져오기(`normalizeTripToObdRow`)에서 **유효한 양수 `1 .. 2,000,000` km 가 들어오면 `Math.round(odo)` 정수로 보존**해 `append_obd` payload에 싣고 `state.settings.currentOdometerKm`·설정 저장소(`localStorage`/IndexedDB, `detectMaxOdometer`)까지 자동 갱신합니다. 값이 없거나 `null`/0 이하/상한 초과일 때만 `null` 유지. **F11QR v1(`F11:1:`)은 기존 계약 그대로 항상 `null` 고정 (100% 하위호환)**.
- **v20 F11QR v2 (NEXT6 R4) · v24 bit 20 `trip_fuel_l`**: `F11:2:` 접두·프레임 `version=2`. v1 레코드 뒤에 `ext_bitmap` u32 LE(bit0..20, **bit21..31=0 — 예약 마스크 `0xFFE00000`**)와 확장 필드가 비트 오름차순으로 붙습니다. bit0..14 인젝터 4실린더 보정량(`inj_c1..c4_mg`)·`inj_max_dev_mg`·`oil_level_mm`·`max_fuel_temp_c`·`rail_max_dev_bar`·`boost_max_dev_bar`·`idle_maf_kgh`·`ibs_v`·`ibs_current_a`·`batt_temp_c`·`alt_max_a`·`egr_pct`, bit15 DTC 블록(`ECU-XXXXXX-YY,…`), bit16 8HP 클러치 A~E(`clutch_fill_mbar`/`clutch_fast_ms`), bit17 `vtg_oil_age`, bit18 `vtg_wear`, **bit19 `odometer_km`(uvarint ×1 km, 유효 `1 .. 2,000,000` — 2026-12-28 와이어 계약 합의, bit19=0·0 이하·상한 초과는 거부/`null`)**, **bit20 `trip_fuel_l`(odometer 바로 뒤, uvarint ×100 = 0.01 L 단위, 유효 raw `1..20000` = `0.01..200.00 L`, raw 0·미포함·v1 은 `null`, 상한 초과는 거부)**. v1 trip 은 종전 키 구성 그대로 복원합니다.
- **F11QR 공용 계약 `fuel_pct` (v22 원복)**: v1/v2 공용 계약대로 복원 파생 `fuel_pct = clamp(fuel_l / 70 × 100)` 소수 1자리(`F11QR_FUEL_TANK_L = 70`) 유지. 앱 UI·설정의 실측 만충 탱크 67L(`VEHICLE_DEFAULTS.tankCapacityL = 67`, 주유 잔량 제안)과는 분리되며, `tests/qr_vectors.json`·`tests/f11qr_v2_vectors.json` 공용 벡터와 일치합니다.
- **v20 R4 진단 스냅샷 카드(`#r4SnapshotCard`)**: v28 부터 OBD 탭 하단(주행요약 가져오기 바로 위) — 최신 v2/R4 스냅샷(인젝터 4실린더 mg, 편차, 오일레벨, EGR, IBS 전압/전류, 배터리온, 발전기 최대, 연료온, 레일·부스트 편차, MAF, TC 오일 열화도·TC 클러치 마모도, DTC, 8HP 클러치 표)를 표시. 데이터가 없으면 `R4 데이터 없음 (NBT v2 인코더 대기)` 빈 상태. v28 부터 라이브 28열 `OBD스캔` 행처럼 R4 값이 `raw_json` 안에만 있어도 `raw_json` 을 안전하게 파싱해 병합 폴백합니다.
- **v21 트립별 구간연비(`#tripMpgCard`, OBD 탭)**: OBD스캔의 `odometer_km`(우선)·`trip_km`(없으면 `raw_json` 안의 값)과 `fuel_l` 만으로 시간순(시각 KST 정렬) 구간을 계산합니다(누적 연료 분사량 등 새 채널 미추가). `curr.fuel_l > prev.fuel_l` 이면 주유 감지로 리셋, 거리 소스 혼용·Δ거리≤0 이면 기준점만 갱신, 짧은 구간(Δ거리<30km 또는 Δfuel<2L)은 `누적 중`으로 기준점을 유지해 다음 유효 행까지 합산, `km/L < 3` 또는 `> 40` 은 `이상치`로 제외합니다. 카드에는 최근 유효 구간 · 가중 평균(Σkm/ΣL) · 최근 5구간 목록과 캡션(`탱크 잔량(정수 L) 기준 추정치 · 30km/2L 이상 구간`)을 표시합니다. OBD 탭 **최신 스캔 이력**의 각 주행요약 행은 보조 줄(`전압 · 냉각 · 냉각 °C`) 끝에 구간 정보(`+134 km · 14.9 km/L`, 짧은 구간은 `+1 km · 누적 중`, 주유 감지는 `주유리셋`, 기준 재설정은 `기준 리셋`)를 같은 줄에 인라인으로 붙입니다(연료 없는 BLE 스캔 행은 기존 표시 그대로). 행 매핑은 `computeTripFuelEfficiency()` 결과의 `toKey` / `skipped.key`(= 입력 행 `tx_id`)로 합니다. 순수 함수 `computeTripFuelEfficiency()` 는 `js/calc.js` 에 있습니다.
- **v21 기록 모달 주행거리 자동 프리필**: `+ 기록` 새 기록(주유 포함) 모달을 열 때 현재 총 주행거리 또는 `detectMaxOdometer()` 최신 양수값을 주행거리 입력에 미리 채우고, 1줄 힌트(`최신 OBD/주행거리 자동 입력`)를 표시합니다. 사용자가 직접 고치거나 지우면 힌트가 사라지며, 기존 기록 수정 시에는 절대 덮어쓰지 않습니다.
- **시각 규약(UTC / ISO `Z`, C 인코더 `gmtime_r`)**: `tx_id`의 `nbt_YYYYMMDD_HHMMSS_pid`는 UTC 벽시계 그대로다(예: `2026-12-25T08:30:15Z` → `nbt_20261225_083015_412`, KST +9시간 변환 없음). `scanned_at`은 UTC ISO 8601 `Z`(`YYYY-MM-DDTHH:MM:SSZ`, 밀리초 없음)로 복원하며 `scanned_epoch_s===0`·bit25=0 은 `""` 결측을 보존한다.
- V14-M(73×73) 알파벳숫자 용량 528자 기준: `F11:1:` 접두 6자 제외 Base45 522자 → 프레임 348B → 실효 payload 332B/페이지. (용량 계산상 페이지당 15건은 이론치 — 실제 C 인코더 `page cap = 6`.)
- 단위 테스트: `npm test` (= `node --test tests/test_qr_codec.mjs tests/test_reports.mjs tests/test_trip_mpg.mjs tests/test_v22.mjs tests/test_v24.mjs tests/test_v25.mjs tests/test_v26.mjs tests/test_v27.mjs tests/test_v28.mjs`, 외부 의존성 0). 벡터는 `tests/qr_vectors.json`·`tests/f11qr_v2_vectors.json` + 교차 기준 벡터(`tests/test_v24.mjs`).

## 5. 부분주유 연비 보정식
- 탱크 용량: **67L** 실측 만충 기준 (공칭 70L · 설정에서 변경 가능) — v22 부터 앱 레이어 `VEHICLE_DEFAULTS.tankCapacityL = 67`, 주유 잔량 제안(`findLatestTripFuelHint`)·UI 표시 기본값도 67L. 단 **F11QR v1/v2 공용 와이어 계약(`F11QR_V1.md` / `V2.md`)의 복원 파생 `fuel_pct` 는 공칭 70L 기준(`F11QR_FUEL_TANK_L = 70`, `clamp(fuel_l / 70 × 100)`) 그대로 유지**(하위호환 · 공용 벡터 7/7 일치)
- 공식:
  `구간 소비량 = 이번 주유량 + (직전 주유후% - 이번 주유후%) × 탱크용량 / 100`
- 주행거리가 비어 있거나(`null`) `0` 이하인 경우 구간 체인을 자동 단절해 이상치 스파이크를 방지합니다.
- v18: 새 주유 기록 입력 시 직전 QR 주행요약(F11QR v1)의 `fuel_l` / `fuel_pct` 로 잔량과 `가득까지 약 nL`을 제안합니다. 모달을 여는 것만으로 입력값을 덮어쓰지 않고 **[잔량 적용]** 을 눌러야만 `주유 후 잔량 (%)` 에 반영됩니다. v23 부터는 **유효한 `fuel_l`(0 이상)이 있으면 설정 탱크(`tankCapacityL`, 기본 67L) 기준 `clamp(0, 100, fuel_l / tankCapacityL * 100)` 을 우선**하고, `fuel_l` 이 없을 때만 QR `fuel_pct`(70L 기준)로 폴백합니다.
- v18: 1탭 **유지비 리포트** 카드 — 최근 12개월 월별 누적 막대(주유 / 정비·수리 / 통행료·기타), 총·유류·유지 원/km, 향후 6개월 예상 유지비(교환주기 urgent·upcoming × 최근 실지불액).
- v19: **QR 카메라 렌즈 자동 우회·수동 전환** — 마지막으로 정상 재생된 카메라 `deviceId` 를 `localStorage`(`f11_qr_camera_device_id`·`f11_qr_camera_label`)에 저장해 `start()` 때 가장 먼저 시도하고, 0×0 또는 검은 화면(32×32 luma 표본 2회 연속 `maxLuma<8 && avgLuma<3`, ~350ms 간격)이면 `enumerateDevices()` 의 다른 렌즈(후면 후보 우선 → 나머지 videoinput)를 `{ deviceId: { exact } }` 로 차례로 시도합니다. QR 스캔 모달 비디오 아래 **[렌즈 전환]** 버튼(다음 렌즈 순환)·`#qrCamSelect`(렌즈 2개 이상일 때)·`v19 · 렌즈 n/N · 후면 2` 상태 표시를 추가했습니다.

## 6. 현재 동기화·연계 상태 (2026-12-29)

- **v28**: OBD 탭 정리 — ① `VTG 오일 나이` → **`TC 오일 열화도`**, `VTG 마모` → **`TC 클러치 마모도`** ② **iDrive QR 회수** 카드를 1탭 카드 패턴(`.card`/`.card-header.has-action`/`.card-head-side`)으로 전환하고 설명 문구(`field-hint`)·`F11QR v1/v2` 배지를 제거 — 제목·`iDrive QR 스캔`/`사진첩에서 불러오기` 버튼·상태/에러 행만 유지, QR 회수함 목록을 카드 안으로 합치고 헤더 `전체 보기`(`openAllCollectedDataModal_('qr')`) 추가 ③ **프로브** 카드 삭제 ④ **최신 스캔 이력** 카드와 **iDrive QR 회수** 최근 목록을 1탭처럼 **기본 최근 3건만 표시 + `더 보기 (전체 N건)` ↔ `접기 (최근 3건)` 토글**(`.log-toggle`·`record-more-btn`, 1.5px 선형 SVG·이모지 0)로 접기 ⑤ **주행요약 가져오기**(`#tripImportCard`, 구 `주행요약 파일 가져오기`)를 OBD 탭 최하단으로 이동하고 `#r4SnapshotCard` 를 그 위로 ⑥ **R4 `raw_json` 폴백** — `hasR4Data_`/`pickLatestR4Record_` 가 `raw_json` 을 안전하게 JSON 파싱해 병합해, 28열 시트 행(`raw_json` 안에만 `qr_version:2`·`idle_maf_kgh`·`trip_fuel_l`)도 R4 카드에 표시(예: `공회전 MAF 46.8 kg/h`·`트립 연료소모 1.25 L`), `sw.js` 캐시 `f11-carlog-v28`·`?v=28`.
- **v27**: ① **수동 선택 렌즈 고정** — 드롭다운·`[렌즈 전환]`으로 직접 고른 렌즈(`selectCamera()`/`start({ pinDeviceId })`)는 그 렌즈만 시도하고 검은 화면·무프레임·트랙 종료·getUserMedia 실패 시 다른 렌즈로 자동 점프하지 않음(렌즈 라벨·`code`·`name`·`message`·진단을 배너에 병기, `LENS_BLACK_FRAME`·`TRACK_ENDED`·`VIDEO_NO_FRAMES`) — v26 의 `렌즈 1 → 렌즈 2` 자동 폴백과 스트림 종료 오탐 수정(자동 시작만 저장 deviceId → 제네릭 → 후면→전면 후보 순회, 죽은 렌즈 저장값은 삭제) ② **`TRACK_ENDED` UI 복구** — `onError` 에서 `scanner.running === false` 면 즉시 버튼 `카메라 끄기` → `카메라 켜기` 로 복구하고 상태줄을 `카메라가 중단되었습니다 — 렌즈를 바꾸거나 사진첩에서 불러오세요.` 로 갱신 ③ `[사진첩에서 불러오기]` 를 에러 배너 바로 아래에 배치해 390px 모바일에서도 잘리지 않게 함 ④ 렌즈 드롭다운 `selectedIndex`/`activeDeviceId`/전환 중 `pendingDeviceId` 정합성 — 전환·실패 중 이전 렌즈로 되돌아가 보이지 않음, `sw.js` 캐시 `f11-carlog-v27`·`?v=27`.
- **v26**: ① 완료 체크 **전역 `part_code` 잠금**(`inFlightCheckCodes`) — 모달을 닫았다가 같은 카드를 다시 열어도 커밋이 끝나기 전 중복 제출을 막고 `이미 저장 중이에요…` 토스트로 안내(해제는 `finally` 에서만, 다른 `part_code` 는 허용) ② 모달 닫기 지연 제거 — `closeModal()`·`renderAll()`·`showToast()` 를 먼저 즉시 실행하고 아웃박스 건수(`listOutbox`)는 비동기 갱신, 늦게 끝난 커밋은 모달 인스턴스 id(`activeModalInstanceId`/`modalInstanceId`)가 일치할 때만 닫아 새로 연 다른 모달을 닫지 않음 ③ `FIXED_ANNUAL` **조기 완료** — 고정일 직전 90일 이내(예: 01-31 항목을 전년 12-29·1-15에 완료) 그 회차 완료로 보아 다음 기한을 1년 뒤(2028-01-31)로 넘겨 `ok` 버킷으로 내림, 90일 넘는 mid-year 완료는 기존 규칙 유지 ④ 교환주기 카테고리 `<select>` 에 **`행정`** 추가(`DEFAULT_CATEGORIES`) + 기본 목록에 없는 기존 카테고리도 `<option selected>` 로 보존, `sw.js` 캐시 `f11-carlog-v26`·`?v=26`.
- **v25 (로컬 브랜치 `feat/v25-nav-icon-and-done-speed`, 프리뷰 승인 전)**: ① 1탭 `홈` 집 아이콘 SVG 좌우 대칭 지붕(`M3 11l9-8 9 8`) — v22 집 SVG 에서 왼쪽 지붕 경사가 빠져 꼭지가 잘린 것처럼 보이던 결함 수정(1.5px 선형 SVG·이모지 0) ② 2탭 라벨 `홈·할 일` → `할 일` (1탭 `홈`과 중복 해소) ③ `완료` 체크 모달 제출 즉시 반응 — 제출 잠금(`disabled`+`저장 중…` 0ms 피드백·중복 `tx_id` 방지), 로컬 저장+아웃박스 적재(`deferFlush`) 후 즉시 모달 닫기·렌더·토스트(`로컬 저장됨 · 시트 동기화 중`), GAS 네트워크 flush 는 백그라운드(성공 시 `시트 반영 완료` / fatal·대기 시 오류·대기 토스트+기존 배너·대기 건수), 로컬 저장 실패 시 메모리·저장소 롤백 후 모달 유지·오류 표시, `sw.js` 캐시 `f11-carlog-v25`·`?v=25`.
- **v24 (로컬 브랜치 `feat/v24-bit20-trip-fuel`, 프리뷰 승인 전)**: `F11QR v2` **bit 20 `trip_fuel_l`** (odometer 바로 뒤, uvarint ×100, 유효 raw 1..20000, 예약 마스크 `0xFFE00000`), `OBD스캔` 템플릿 **73열**(`vtg_wear` 바로 뒤 `trip_fuel_l`; `gas/Code.gs`·`SHEET_SCHEMA.md` 만 갱신, 라이브 시트/스크립트 무변경, 72열 템플릿은 `migrateObdHeaders_` 가 `trip_fuel_l` 한 열만 자동 보충), **정밀 트립 연비**(`computeTripFuelEfficiency` — 유효한 `trip_fuel_l`≥0.05L + `trip_km`≥1km 이면 `trip_km / trip_fuel_l` 소수 1자리 우선, 짧은 시내 구간도 즉시 계산; 없으면 기존 탱크 잔량 차분 30km/2L 이상 폴백 그대로), 최신 스캔 이력·트립별 구간연비 카드·R4 스냅샷·OBD 상세 모달에 `소모 4.25L` / `트립 연료소모 4.25 L · 14.1 km/L` 작게 표시(0 이모지), `sw.js` 캐시 `f11-carlog-v24`·`?v=24`.
- **v23**: 주유 잔량 제안 UI 계산만 수정 — QR/서버 계약(`F11QR_FUEL_TANK_L = 70`·공용 벡터)은 그대로 두고, `findLatestTripFuelHint()` 가 유효한 `fuel_l`(0 이상 유한수)이 있으면 설정 탱크(`tankCapacityL`, 기본 67L)로 `clamp(0, 100, fuel_l / tankCapacityL * 100)` 우선 계산, `fuel_l` 이 없을 때만 `fuel_pct` 폴백(음수·비유한수 `fuel_l` 은 무효 처리). `sw.js` 캐시 `f11-carlog-v23`·`?v=23`.
- **v22 (로컬 브랜치 `feat/v22-home-kpi-report-ux`, 프리뷰 승인 전)**: 1탭 이름·아이콘 `주유·연비` → **`홈`**(집 모양 1.5px 선형 SVG) · 상단 KPI 2×2 재배치(**좌상단 총 주행거리 · 우상단 최근 주유 단가 · 좌하단 평균 연비 · 우하단 최근 연비**) · **유지비 리포트 연 단위**(연도 이전/다음, `2026년 유지비`, 월별 막대·km당 비용·향후 6개월 예상 유지, 종료일이 오늘 이후이고 미래 일자 기록이 있으면 **확정 vs 예정** 금액 분리 `#reportHeadScheduledSplit`) + **전체 보기** 상세 모달(`시작일 ~ 종료일` `input[type=date]` 양 끝 포함·윤년 02-29 포함, 빠른 프리셋 `올해·작년·최근 3개월·전체`, 총 지출·월평균, 카테고리별 합계·비율 막대, 주행거리·km당 유지비, 월별(24개월 초과는 연도별) 지출 — `computeRangeReport`/`renderRangeReportHtml`) · **전체 기록 15건 + `더 보기 (+N건)`** 15건씩 추가(필터·검색 변경 시 15건 리셋, 15건 이하면 버튼 숨김 — `computeRecordPage`) · 3탭 교환주기 **미루기 항목 최하단 정렬**(`sortCyclesWithSnoozeLast`, 임박/교체필요 → 정상 → 미루기) · **눈에 띄는 로그 행 탭/Enter → 해당 OBD 스캔 스냅샷 상세 모달**(`buildNotableLogItems`, 미완료 리콜은 리콜 수정 모달, `>` 꺾쇠·키보드 포커스) · 실측 만충 탱크 **67L** 기본값(앱 config·잔량 제안·설정 폴백 — F11QR 복원 `fuel_pct` 는 공용 계약 70L 유지), `sw.js` 캐시 `f11-carlog-v22`·`?v=22`.
- **v21 (로컬 브랜치 `feat/v21-trip-mpg-and-odo-prefill`, 프리뷰 승인 전)**: OBD 탭 **트립별 구간연비** 카드(`#tripMpgCard`, `computeTripFuelEfficiency`) + 새 기록 모달 **주행거리 자동 프리필**(`최신 OBD/주행거리 자동 입력` 힌트, 수정 시 덮어쓰기 금지), `sw.js` 캐시 `f11-carlog-v21`·`?v=21`.
- **v20 (로컬 브랜치 `feat/v20-r4-and-odo`, 프리뷰 승인 전)**: 비공개 레포 `846a22c`(NEXT6 R4, sw v6)를 v19 베이스에 기능 보존 통합 — `F11QR v2` 디코더/인코더(v1 100% 하위호환), OBD 탭 **R4 진단 스냅샷 카드**, **`odometer_km` 계약 오픈**(양수만 `Math.round` 보존 → `append_obd`·총 주행거리 자동 갱신, 없으면 null), outbox `mergeOutboxIntoSnapshot`(오프라인·FAILED 변이 보존)·`enqueueMany`(created_at 1ms FIFO·1회 flush), `gas/Code.gs` 템플릿 **72열 R4 스키마** + `OBD_SCHEMA_COLS` 자동 보충 + 라이브 v2.0 28열은 `SCHEMA_MISMATCH` 로 헤더 무변경(append 는 실제 헤더 이름 기반 안전 매핑) + `get_health_summary.r4Summary`, `sw.js` 캐시 `f11-carlog-v20`·`?v=20`. 라이브 `main`·배포에는 아직 반영되지 않았습니다.
- **공개 PWA**: `begam404/f11-carlog-pwa` — `sw.js` 캐시 `f11-carlog-v19`(v19: **QR 카메라 렌즈 자동 우회·수동 전환** — 저장된 `deviceId` 우선 시도, 검은 화면·0×0 자동 판정 후 후면 렌즈 우선으로 다음 `deviceId` 시도, QR 스캔 모달 `[렌즈 전환]`·`#qrCamSelect`·`v19 · 렌즈 n/N` 표시 / v18: **유지비 리포트** — 1탭 `카테고리별 지출` 아래 **유지비 리포트** 카드: 최근 12개월 총 유지비·월평균, 월별 누적 막대(주유·정비/수리·통행료/기타), 총·유류·유지 원/km, 향후 6개월 예상 유지비(도래 항목·최근 실지불액·이력없음) / **주유 잔량 제안** — 새 주유 기록 모달에 직전 QR 주행요약 `fuel_l`/`fuel_pct` 힌트 + `가득까지 약 nL` + `[잔량 적용]`, 사용자 입력 자동 덮어쓰기 없음 / `gas/Code.gs` 템플릿에 `migrateObdHeaders()`(44열 템플릿 헤더 보충, 라이브 v2.0 28열 헤더는 `SCHEMA_MISMATCH` 로 거부)와 `get_health_summary` 병합 — 라이브 Apps Script는 수동 배포 필요 / v17: **카메라 검은 화면 수정** — `srcObject` 전에 `muted/defaultMuted/playsInline/autoplay` 세팅 + 즉시 `play()`·메타데이터 때 재시도, 2.5초 프레임 없음 시 단순 제약 2단계 폴백(`facingMode` ideal → `video:true`), 재시도 후에도 0×0·paused 면 진단 배너(`readyState`·`videoWidth×videoHeight`·`paused`·`track.readyState`·`err.name`) / **뒤로가기 처리** — `openModal()` 시 `{f11Modal:true}` history 항목 1개만 유지, 모달에서 뒤로가기 = 모달만 닫기(QR 카메라 정지 포함), 메인 화면 뒤로가기 2번(2초 내) = 종료·1번째는 `뒤로가기를 한 번 더 누르면 앱이 종료됩니다` 토스트, 부트 시 `{f11Root:true}` → `{f11Guard:true}` 가드 / v15: 라이트 스튜디오 앱 아이콘·마스케일블 82% 안전영역 / v16: **시작 화면**을 아이콘 대신 화이트 스튜디오 F11 전체 화면(`icons/splash-f11.jpg`, 1080×2400)으로 — `index.html` 최상단 `#appSplash` 오버레이를 첫 프레임부터 띄우고 앱 셸 첫 렌더 후 최소 0.9초 뒤 420ms 페이드아웃(`dismissSplash_`), 스플래시 동안 `theme-color` `#D9DDE2` → 종료 시 `#000000`, `manifest` `background_color` `#D9DDE2`(OS WebAPK 런치 스플래시 배경) / iDrive QR 회수에 **사진첩에서 불러오기**(`#qrGalleryFile` + `decodeQrFromImageFile`) 추가. v14: **`통행료`** 카테고리 추가(`#38BDF8`) + 1탭 `카테고리별 지출` 아래 **`고속도로 주행 기록`** 카드 — 누적 통행료·이번 달 요약, 최근 3건(`입구 → 출구`·날짜/메모·요금), `전체 보기`/`통행료` 지출 행 탭 → **고속도로 주행 기록** 모달(`전체`·`이번 달` 필터, 전체 목록, 행 탭 → 기존 기록 수정/삭제 모달 재사용) / Muse 하이패스 주 1회 자동 수집 행(`category=통행료`, `part_code=TOLL`, `tx_id=hipass-YYYYMMDDHHMM-입구-출구-요금`, `place=출구`, `memo=출구일시 HH:MM · 하이패스 자동수집`) 전담 — 0 이모지·기존 토큰 재사용). v13: 3탭 **최근 정비 · OBD 로그** 기본 최근 3건 접힘 + `더보기 (전체 N건)` ↔ `접기 (최근 3건)` 토글, OBD 행 탭 → 스캔 상세 모달, 시각 KST 정규화 / OBD 탭 **최신 스캔 이력** 헤더에 `전체 보기` 버튼 → **전체 회수 데이터** 모달(`전체` · `실주행` · `대기·ACC` · `QR` 필터, OBD 스캔 전체 + `qr_trips` 미중복분 최신순, 행 탭 → 상세 → `← 전체 목록` 복귀) / 1탭 **주유단가** 라인 차트 하단에 `5만·9.8만·10.1만` 금액 라벨. v12: 1탭 `주유단가` ↔ `주유금액` 전환 토글, `OBD 데이터 분석` 카드·iDrive QR 회수 상단 이동.
- **라이브 GAS API**: `F11 차계부 API` **배포 버전 3** — 시트 `v2.0` 5탭(`설정`·`기록`·`교환주기`·`리콜`·`OBD스캔`) 적응형, `OBD스캔` **28열**, `normalizeObdPayload_` 별칭 정규화, `append_obd` 응답에 `tx_id` 반환. 레포의 `gas/Code.gs`는 v1 템플릿이므로 **라이브 Apps Script에 덮어쓰지 말 것** (28열 스키마·계약은 [`gas/SHEET_SCHEMA.md`](./gas/SHEET_SCHEMA.md)).
- **Android 로거 연계**: `musa-lab-hm/f11-obd-logger` `219a033` (`v0.4-fieldtest`, GHA run `51556483961` success, JVM `48/48 PASS`).
  - 주행 중: 표준 OBD-II 전용(`0x6F1` 0회)
  - 선행 주행 후 주차(`차속 0 + RPM 0` 지속) 알림에서 사용자 확인 시 단건 `0x6F1` 풀링(`KOMBI 22D10D`, `VTG 224003`, `EGS/DDE`) → `append_obd` 28열 적재
- **실차 프로브 v2 결과 요약(민감정보 제외)**: `KOMBI(60) 22D10D` 멀티프레임 응답 정상(`ATFC` 적용 시 정상 파싱), `VTG(19) 224003` 긍정 응답, `EGS(18)`·`DDE(12)`는 시동 OFF(`RPM 0`)에서 `NO DATA` — 추후 시동 ON + `probe-pause` 상태에서 1회 확인 후 `probe.html` 졸업.
- 공개 레포에는 차량번호·VIN·토큰·`/exec` URL·시트 ID·실제 주행거리 등 개인정보/비밀값을 적지 않습니다.
