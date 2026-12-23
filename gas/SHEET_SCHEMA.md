# Google Sheets 4탭 스키마 & AI 비서 연동 규약

## 1. 탭 구성 (`setupSheets()` 자동 생성)

### 탭 1: `기록`
| 컬럼 | 타입 / 예시 | 설명 |
|---|---|---|
| `id` | `rec_17349...` | 고유 레코드 ID |
| `tx_id` | UUIDv4 | 멱등키 (중복 전송 방지) |
| `date` | `YYYY-MM-DD` | 결제/작업일 |
| `category` | `주유` / `정비` / `수리` / `세금·보험·검사` / `세차` / `기타` | 고정 해제(신규 카테고리 추가 가능) |
| `part_code` | `ENG_OIL`, `TAX_CAR`, ... | `교환주기` 탭과 연결되는 고정 키 (SSOT 파생 계산) |
| `title` | 문자열 | 항목명 |
| `amount` | 정수(원) | `0` 허용(리콜/무상점검) |
| `odometer_km` | 정수 또는 **빈 칸** | 누락 시 `0`이 아니라 **반드시 빈 칸** |
| `liters` | 실수 | 주유 시 주유량(L) |
| `unit_price` | 정수 | 리터당 단가(원/L) |
| `after_pct` | 0~100 | 주유 직후 잔량(%) — 부분주유 보정용 |
| `is_full` | `TRUE` / `FALSE` | 만땅 여부 |
| `vendor` | 문자열 | 주유소/정비소 |
| `memo` | 문자열 | 비고 |
| `source` | `pwa` / `ai_pickle` / `ai_muse` / `import` | 입력 출처 |
| `recall_id` | `RC-01` 등 | 리콜 완료 시 연결 |
| `created_at` | ISO-8601 | 생성 시각 |
| `updated_at` | ISO-8601 | 수정 시각 |
| `deleted_at` | ISO-8601 또는 빈 칸 | 소프트 삭제 시각 |

### 탭 2: `교환주기`
`part_code`, `name`, `category`, `rule_type`(`RELATIVE`/`FIXED_ANNUAL`/`WINDOW_BIENNIAL`/`NONE`), `interval_km`, `interval_months`, `fixed_mmdd`(예: `01-31`), `window_start_mmdd`(예: `06-01`), `window_end_mmdd`(예: `10-31`), `base_year`, `last_date`, `last_km`, `note`, `updated_at`

- `기록` 탭에 동일 `part_code`의 활성 레코드가 있으면 PWA가 **자동으로 최신 `date`/`odometer_km`를 파생 사용**합니다. (AI 비서가 `기록` 탭에 입력만 해도 교환주기 게이지 자동 갱신)

### 탭 3: `리콜`
`recall_id`, `title`, `campaign_no`, `issued_date`, `status`(`미완료`/`예약`/`완료`/`해당없음`), `completed_date`, `completed_km`, `memo`, `updated_at`

### 탭 4: `OBD스캔`
`scan_id`, `tx_id`, `timestamp`, `odometer_km`, `adapter`, `vin`, `rpm`, `coolant_c`, `iat_c`, `boost_bar`, `egt_pre_dpf_c`, `battery_v`, `module_v`, `fuel_level_pct`, `accel_pct`, `egs_oil_c`, `vtg_front_nm`, `vtg_target_nm`, `engine_oil_c`, `post_ic_c`, `dpf_soot_g`, `dpf_ash_g`, `dpf_diff_bar`, `dpf_regen_active`, `dpf_dist_since_km`, `dpf_avg_regen_km`, `dtc_stored`, `dtc_pending`, `raw_json`, `memo`, `source`

---

## 2. AI 비서(피클·뮤즈) 연동 규약

- **권장 경로 (안전)**: Apps Script Web App API `POST` 호출 (`Content-Type: text/plain;charset=utf-8`):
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
