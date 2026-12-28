# Google Sheets 스키마 & AI 비서 연동 규약

> **운영 기준 (2026-12-24)** — 실제 운영 시트는 `v2.0` **(5탭: `설정`·`기록`·`교환주기`·`리콜`·`OBD스캔`)** 이고, 라이브 Apps Script `F11 차계부 API`(배포 **버전 3**)는 시트 1행의 **실제 헤더 이름을 읽어 동작하는 적응형 코드**입니다. `OBD스캔`은 **28열 확정 스키마**이며 `normalizeObdPayload_` 별칭 정규화가 들어 있습니다.
>
> ⚠️ **이 레포의 [`gas/Code.gs`](./Code.gs)는 초기 v1(4탭) 템플릿입니다. 라이브 Apps Script에 그대로 덮어쓰지 마세요.** 덮어쓰면 28열 `OBD스캔`, 별칭 정규화, 헤더 기반 적응 쓰기, 교환주기 수식 보호가 사라집니다. v1 설명은 아래 §4에 참고용으로만 남겼습니다.
>
> **v18 덧붙임**: 레포 템플릿 `gas/Code.gs` 에 Antigravity 71f7cdf 의 `migrateObdHeaders()`(구 28열 템플릿 → 44열 헤더 안전 보충)와 `get_health_summary`(읽기 전용 상태 요약)를 병합했습니다. 라이브 Apps Script에는 자동 반영되지 않으며, 반영하려면 Apps Script 편집기에서 수동 복사·배포가 필요합니다. `migrateObdHeaders()` 를 라이브 v2.0 28열 시트에 실행하면 헤더가 템플릿과 달라 `{ ok:false, skipped:true, code:'SCHEMA_MISMATCH' }` 로 거부하고 아무것도 바꾸지 않습니다.
>
> **v20 덧붙임**: 템플릿 `OBD스캔`이 **72열**(44열 + NEXT6 R4 28열)로 넓어졌습니다. `migrateObdHeaders()` 는 헤더가 72열 템플릿 접두와 일치할 때(예: 구 44열 템플릿)만 그리드 열 확장·누락 28열 보충을 하고 `OBD_SCHEMA_COLS=72` 를 기록합니다. 라이브 v2.0 28열처럼 다른 헤더는 여전히 `SCHEMA_MISMATCH` 로 거부하고 **헤더·그리드 열조차 건드리지 않습니다** — 이 경우 `append_obd` 는 헤더를 바꾸지 않고 시트의 **실제 헤더 이름으로 열을 매핑**해 안전하게 append합니다(헤더에 없는 R4 필드는 쓰지 않음). `get_health_summary` 에는 `r4Summary`(오일레벨·인젝터 편차·EGR 평균·IBS·배터리온·발전기 최대·DTC·최신 8HP 클러치)가 추가되었습니다.
> 
> **v20 `odometer_km` 계약**: QR v2 복원·주행요약 JSON 가져오기에서 유효한 양수 `1 .. 2,000,000` km 가 들어오면 `Math.round` 정수로 보존해 `append_obd`·시트·총 주행거리에 반영하고, 값이 없거나 `null`/0 이하/상한 초과일 때만 빈 칸(`null`)으로 둡니다. **F11QR v1(`F11:1:`)은 종전 계약 그대로 항상 `null` 고정**(100% 하위호환). `F11QR v2 (F11:2:)` 는 `ext_bitmap` **bit19** 에 `odometer_km`(uvarint, 스케일 ×1, 유효 범위 `1..2,000,000`, 예약 비트 `bit20..31`=0 이 아니면 거부)를 싣습니다. bit19=0·무효값은 복원 `null` 유지(PWA 설정 주행거리로 덮지 않음).
>
> **v24 덧붙임 (NEXT6 R4 FUEL)**: 템플릿 `OBD스캔`이 **73열**(44열 + NEXT6 R4 28열 + `trip_fuel_l`)로 넓어졌습니다. `F11QR v2` 의 `ext_bitmap` 은 **bit 20 = `trip_fuel_l`** 을 추가하고 예약 비트 마스크를 **`0xFFE00000` (bit 21..31)** 으로 변경했습니다. `trip_fuel_l` 은 `odometer_km`(bit19) 바로 뒤, 비트 오름차순으로 직렬화되며 `uvarint ×100`(0.01 L 단위)·유효 raw `1..20000`(0.01..200.00 L) 입니다. raw 0·bit20 미포함·v1 은 `null`(하위호환), 상한 초과는 거부합니다. `migrateObdHeaders()` 는 `OBD_SCHEMA_COLS !== '73'` 일 때 헤더 접두 일치를 확인한 뒤 부족한 `trip_fuel_l` 열만 보충해 `73` 으로 기록합니다(라이브 v2.0 28열은 종전처럼 `SCHEMA_MISMATCH` · 무변경). 라이브 Apps Script/시트는 이 버전에서 변경하지 않았습니다.

---

## 1. 라이브 v2.0 운영 시트 (5탭)

| 탭 | 열 수 | 용도 |
|---|---:|---|
| `설정` | 3 | 차량·탱크 용량(`tank_capacity_l`, 70L)·`schema_version`(2.0)·연비 공식 등 key/value 설정 |
| `기록` | 18 | 주유·정비·수리·세금·보험·검사·세차·기타 기록 |
| `교환주기` | 13 | `part_code`별 교환 주기와 시트 수식 파생값 |
| `리콜` | 8 | 리콜 캠페인과 완료 여부 |
| `OBD스캔` | **28** | OBD/PWA/러너/주행요약 스캔 1건 = 1행 |

- Apps Script는 **헤더 이름으로 열을 찾아** 읽고 쓰므로 열 순서가 바뀌어도 동작합니다.
- `교환주기`의 수식 4열(`last_date`, `last_km`, `next_date`, `next_km`)은 서버가 **절대 쓰지 않습니다**(수식 보존). 이 값들은 `기록` 탭의 `part_code` 기준 `MAXIFS` 수식이 파생하는 단방향 SSOT입니다.

### 탭 1: `설정`
`key`, `value`, `note` — 예: `vehicle_name`, `fuel_type`, `tank_capacity_l`(70), `schema_version`(2.0), `fuel_formula`. 차량번호·VIN 등 민감값은 이 공개 문서에 적지 않습니다.

### 탭 2: `기록` (18열)
`tx_id`, `date`, `category`, `part_code`, `title`, `amount`, `odometer_km`, `fuel_l`, `unit_price`, `is_full`, `level_after_pct`, `interval_km`, `interval_mpg_est`, `interval_mpg_full`, `place`, `memo`, `source`, `recall_id`

- `category`: `주유` / `정비` / `수리` / `세금·보험·검사` / `세차` / `기타`
- `odometer_km`: 모르면 `0`이 아니라 **빈 칸**
- PWA v1 필드명 ↔ 시트 v2 헤더 별칭: `liters ↔ fuel_l`, `after_pct ↔ level_after_pct`, `vendor ↔ place`
- 신규 주유 행의 `interval_km`·`interval_mpg_est`·`interval_mpg_full`은 서버가 v2 공식(탱크 70L·직전 주유 후 잔량%)으로 자동 계산합니다.

### 탭 3: `교환주기` (13열)
`part_code`, `name`, `category`, `rule_type`, `interval_km`, `interval_months`, `window_start_mmdd`, `window_end_mmdd`, `last_date`, `last_km`, `next_date`, `next_km`, `note`

- `rule_type`: `RELATIVE` / `FIXED_ANNUAL` / `WINDOW_BIENNIAL` / `NONE`
- `FIXED_ANNUAL`의 고정일(`fixed_mmdd`, 예 `01-31`)은 시트의 `window_start_mmdd` 열에 저장됩니다.
- `last_date`·`last_km`·`next_date`·`next_km`(I~L열)은 수식이므로 API로 쓰지 않습니다.

### 탭 4: `리콜` (8열)
`recall_id`, `opened_date`, `agency`, `title`, `status`, `completed_date`, `completed_km`, `note`

- `status` 시트 어휘: `리콜완료` / `확인필요` / `진행중` / `해당없음` (PWA에서는 각각 `완료` / `미완료` / `예약` / `해당없음`으로 매핑)

### 탭 5: `OBD스캔` — 28열 확정 스키마
실제 시트 1행 헤더 순서(기존 15열 뒤에 13열이 append된 순서):

| # | 컬럼 | 설명 / 단위 |
|---:|---|---|
| 1 | `tx_id` | 멱등키(주행 세션·스캔당 1개). 중복 방지 기준 |
| 2 | `scanned_at` | 스캔/주행요약 시각 — KST `YYYY-MM-DD HH:mm` 로컬 스탬프 |
| 3 | `source` | 입력 출처 (예: `pwa_ble`, `nbt_most2_trip`, `android_logger`) |
| 4 | `odometer_km` | 누적 주행거리 (km, KOMBI `22D10D`) |
| 5 | `battery_v` | 배터리 전압 대표값 (V) |
| 6 | `coolant_c` | 냉각수 온도 대표값 (°C) |
| 7 | `oil_c` | 엔진오일 온도 (°C) |
| 8 | `intake_c` | 흡기(인테이크) 온도 (°C) |
| 9 | `fuel_pct` | 연료 잔량 (%) |
| 10 | `boost_bar` | 부스트 압 (bar, `(MAP − Baro) ÷ 100`) |
| 11 | `atf_c` | 미션(ATF) 오일 온도 (°C, EGS) |
| 12 | `dpf_soot` | DPF 수트 질량 (g) |
| 13 | `dtc_codes` | DTC 코드 문자열 — 저장 코드 + 대기 코드 `코드 (pending)`, 쉼표 구분 |
| 14 | `raw_json` | 요청 payload 전체 JSON (서버가 생성) |
| 15 | `memo` | 비고 (기본 빈 문자열) |
| 16 | `fuel_l` | 연료량 (L) |
| 17 | `range_km` | 주행가능거리 (km) |
| 18 | `battery_soc_pct` | 배터리 SOC (%) |
| 19 | `ambient_temp_c` | 외기온 (°C) |
| 20 | `start_clt_c` | 주행 시작 시점 첫 냉각수 온도 (°C) |
| 21 | `warmup_to_75c_s` | 주행 시작 → 냉각수 75 °C 첫 도달까지 걸린 초(정수), 미도달은 빈 칸 |
| 22 | `min_batt_v` | 주행 중 최저 배터리 전압 (V) |
| 23 | `max_clt_c` | 주행 중 최고 냉각수 온도 (°C) |
| 24 | `max_eoil_c` | 주행 중 최고 엔진오일 온도 (°C) |
| 25 | `max_atf_c` | 주행 중 최고 ATF 온도 (°C) |
| 26 | `diffp_idle_hpa` | 아이들 시 DPF 차압 (hPa) |
| 27 | `diffp_load_hpa` | 부하 시 DPF 차압 (hPa) |
| 28 | `dpf_regen_interrupted` | DPF 재생 중단 여부 — `TRUE` / `FALSE` (값 없으면 빈 칸) |

- 28개 컬럼 이름은 위 목록이 전부이며, `scan_id`·`adapter`·`vin`·`rpm`·`dtc_stored`·`dtc_pending`·각종 min/max 통계 같은 부가 필드는 **별도 컬럼이 아니라 `raw_json` 안에 보존**됩니다.
- 결측값은 `0`을 채우지 않고 **빈 칸**(`null`/빈 문자열)으로 둡니다.
- `raw_json`은 클라이언트가 보내지 않아도 서버가 정규화된 요청 payload 전체를 `JSON.stringify`해 자동 기록합니다.

---

## 2. `append_obd` 계약 (정규화 · 멱등 · 응답)

- **호출**: Apps Script Web App에 `POST`, `Content-Type: text/plain;charset=utf-8`
  ```json
  {
    "token": "<API_TOKEN>",
    "action": "append_obd",
    "payload": {
      "tx_id": "…",
      "scanned_at": "2026-12-24 18:40",
      "source": "android_logger",
      "odometer_km": 100000,
      "battery_v": 12.41,
      "coolant_c": 89,
      "intake_c": 24,
      "boost_bar": 0.42,
      "start_clt_c": 21,
      "warmup_to_75c_s": 420,
      "min_batt_v": 11.58,
      "max_clt_c": 91
    }
  }
  ```
- `LockService`로 직렬화하며, 토큰이 틀리면 `{ ok: false, code: 'UNAUTHORIZED' }`.

### 2-1. `normalizeObdPayload_` 별칭 정규화
PWA·OBD 로거·HU_NBT 주행요약이 보내는 구/신 필드명을 시트 헤더가 읽는 표준 키로 맞춥니다. **원본 키도 그대로 보존**되어 `raw_json`에 남습니다. (표준 키가 비어 있을 때만 별칭에서 채웁니다.)

| 시트 표준 키 | 허용 별칭 |
|---|---|
| `scanned_at` | `timestamp` |
| `oil_c` | `engine_oil_c` |
| `intake_c` | `iat_c` |
| `fuel_pct` | `fuel_level_pct` |
| `atf_c` | `egs_oil_c` |
| `dpf_soot` | `dpf_soot_g` |
| `dtc_codes` | `dtc_stored` |
| `adapter` | `source === 'nbt_most2_trip'`이면 기본값 `'HU_NBT MOST2 + CDS'`, `qr_version === 2` 이면 `'HU_NBT F11QR v2'` |
| `clutch_a_fill_mbar`…`clutch_e_fill_mbar` / `clutch_a_fast_ms`…`clutch_e_fast_ms` | `clutch_fill_mbar[]` / `clutch_fast_ms[]` 배열 평탄화 (v20) |

- `dpf_regen_interrupted`: 불리언/숫자/문자열 입력을 시트용으로 정규화 — `true`·`1`·`'TRUE'`·`'1'` → **`'TRUE'`**, `false`·`0`·`'FALSE'`·`'0'` → **`'FALSE'`**.
- `scanned_at`은 KST `YYYY-MM-DD HH:mm` 로컬 스탬프로 저장합니다.
- `dtc_codes`는 저장 코드(`dtc_stored`)와 대기 코드(`dtc_pending`)를 합쳐 `코드, 코드 (pending)` 형태의 문자열로 기록합니다.

### 2-2. `tx_id` 중복 방지와 응답 규약
- `tx_id`는 `payload.tx_id`(없으면 `payload.id`)를 사용하고, 둘 다 비어 있으면 서버가 `obd_<epoch ms>`를 만듭니다.
- `OBD스캔` 탭의 `tx_id` 열에 이미 같은 값이 있으면 **행을 추가하지 않고** 중복 응답을 돌려줍니다. 같은 `tx_id`를 재전송해도 정확히 1행만 남습니다.
- `scan_id`는 시트 컬럼이 아니며 응답용 식별자입니다(요청에 `scan_id`가 있으면 그 값, 없으면 `tx_id`).

| 상황 | 응답 |
|---|---|
| 신규 적재 | `{ "ok": true, "deduped": false, "tx_id": "…", "scan_id": "…", "row": 2 }` (`row` = 추가된 시트 행 번호) |
| 중복 `tx_id` | `{ "ok": true, "deduped": true, "tx_id": "…", "scan_id": "…" }` (행 추가 없음) |
| 토큰 오류 | `{ "ok": false, "code": "UNAUTHORIZED" }` |

---

## 3. AI 비서(피클·뮤즈)·로거 연동 규약

- **권장 경로 (안전)**: Apps Script Web App API `POST` (`Content-Type: text/plain;charset=utf-8`)
  ```json
  {
    "token": "<API_TOKEN>",
    "action": "append_record",
    "payload": {
      "tx_id": "pickle-20261223-001",
      "date": "2026-12-23",
      "category": "정비",
      "part_code": "ENG_OIL",
      "title": "엔진오일 교환",
      "amount": 180000,
      "odometer_km": 100000,
      "vendor": "정비소명",
      "source": "ai_pickle"
    }
  }
  ```
- **시트 직접 기입 시 주의**:
  1. `tx_id`를 중복 없이 생성하세요 (예: `ai_muse_20261223_01`).
  2. 주행거리를 모르면 `0` 대신 **빈 칸**으로 두세요.
  3. 소모품/행정 일정은 반드시 `part_code`를 채워 주세요 (`ENG_OIL`, `TAX_CAR`, `INS_AUTO`, `INSP_BIENNIAL` 등).
  4. `OBD스캔`은 직접 손대지 말고 `append_obd` API로만 추가하세요 (`tx_id` 멱등성·`raw_json` 보존).
- 액션 목록(라이브): `sync_all`(= `bootstrap`), `append_record`(= `addRecord`), `update_record`, `delete_record`, `check_maintenance`(= `checkTodo`), `upsert_cycle`(= `addCycle`/`updateCycle`), `update_recall`, `append_obd`(= `addObd`), `bulk_import`, `ping`.
- 템플릿 `gas/Code.gs`(v18) 액션 목록: 위에 더해 읽기 전용 `get_health_summary` — 최근 10건 스캔 요약, DPF·배터리 통계, 최신/평균 유가, 총 누적 지출(`totalSpendKrw`), 미완료 리콜 수(`openRecalls`)를 반환합니다. 템플릿 `normalizeObdPayload_` 는 `max_egt_c → egt_pre_dpf_c`, `max_boost_bar → boost_bar`, `avg_batt_v → battery_v` 별칭도 보충합니다.

---

## 4. 참고: 레포 `gas/Code.gs` v1 템플릿 (레거시 — 라이브 덮어쓰기 금지)

> 아래는 최초 4탭(`기록`·`교환주기`·`리콜`·`OBD스캔`) Google Sheets를 새로 만들 때 쓰는 **초기 템플릿 설명**입니다. 실제 운영 시트(v2.0, 5탭)와 열 구성·헤더 이름이 다르므로, 라이브 Apps Script에 이 파일을 붙여넣지 마세요.

### v1 탭 1: `기록` (19열)
`id`, `tx_id`, `date`, `category`, `part_code`, `title`, `amount`, `odometer_km`, `liters`, `unit_price`, `after_pct`, `is_full`, `vendor`, `memo`, `source`, `recall_id`, `created_at`, `updated_at`, `deleted_at`

### v1 탭 2: `교환주기` (14열)
`part_code`, `name`, `category`, `rule_type`, `interval_km`, `interval_months`, `fixed_mmdd`, `window_start_mmdd`, `window_end_mmdd`, `base_year`, `last_date`, `last_km`, `note`, `updated_at`

### v1 탭 3: `리콜` (9열)
`recall_id`, `title`, `campaign_no`, `issued_date`, `status`, `completed_date`, `completed_km`, `memo`, `updated_at`

### v1 탭 4: `OBD스캔` (73열 템플릿 — 44열 v1 + 28열 NEXT6 R4 + `trip_fuel_l`)
`scan_id`, `tx_id`, `timestamp`, `odometer_km`, `adapter`, `vin`, `rpm`, `coolant_c`, `iat_c`, `boost_bar`, `egt_pre_dpf_c`, `battery_v`, `module_v`, `fuel_level_pct`, `accel_pct`, `egs_oil_c`, `vtg_front_nm`, `vtg_target_nm`, `engine_oil_c`, `post_ic_c`, `dpf_soot_g`, `dpf_ash_g`, `dpf_diff_bar`, `dpf_regen_active`, `dpf_dist_since_km`, `dpf_avg_regen_km`, `fuel_l`, `range_km`, `battery_soc_pct`, `ambient_temp_c`, `start_clt_c`, `warmup_to_75c_s`, `min_batt_v`, `max_clt_c`, `max_eoil_c`, `max_atf_c`, `diffp_idle_hpa`, `diffp_load_hpa`, `dpf_regen_interrupted`, `dtc_stored`, `dtc_pending`, `raw_json`, `memo`, `source`,
`qr_version`, `inj_c1_mg`, `inj_c2_mg`, `inj_c3_mg`, `inj_c4_mg`, `inj_max_dev_mg`, `oil_level_mm`, `max_fuel_temp_c`, `rail_max_dev_bar`, `boost_max_dev_bar`, `idle_maf_kgh`, `ibs_v`, `ibs_current_a`, `batt_temp_c`, `alt_max_a`, `egr_pct`, `clutch_a_fill_mbar`, `clutch_b_fill_mbar`, `clutch_c_fill_mbar`, `clutch_d_fill_mbar`, `clutch_e_fill_mbar`, `clutch_a_fast_ms`, `clutch_b_fast_ms`, `clutch_c_fast_ms`, `clutch_d_fast_ms`, `clutch_e_fast_ms`, `vtg_oil_age`, `vtg_wear`, `trip_fuel_l`

> 실제 `OBD스캔` 시트는 §1의 **28열**만 사용합니다. 위 73열은 템플릿 `Code.gs`의 `HEADERS` 정의이며 라이브 시트와 다릅니다. 라이브 28열에 `append_obd` 가 들어오면 템플릿 `Code.gs` 는 헤더를 바꾸지 않고 실제 헤더 이름으로 매핑해 씁니다. (`trip_fuel_l` 은 QR v2 bit20, `uvarint ×100` = 0.01 L 단위, 유효 0.01..200.00 L.)
