export const VEHICLE_DEFAULTS = {
  model: '2013 BMW F11 525d xDrive',
  engine: 'N47D20T1 / DDE731',
  ecuSwId: '',
  plate: 'F11 525d',
  vin: '',
  initialOdometerKm: 0,
  tankCapacityL: 67, // 실측 만충 기준 67L (공칭 70L — F11 525d xDrive, M5 는 80L). 설정에서 변경 가능
  dongle: 'Vgate iCar Pro 2S (BLE 4.0)'
};

export const DEFAULT_CATEGORIES = [
  '주유',
  '통행료',
  '정비',
  '수리',
  '세금·보험·검사',
  '행정',
  '세차',
  '기타'
];

export const CATEGORY_COLORS = {
  '주유': '#3E6AE1',
  '통행료': '#38BDF8',
  '정비': '#30D158',
  '수리': '#FF9F0A',
  '세금·보험·검사': '#8E8E93',
  '세차': '#5A82F2',
  '기타': '#5C5C60'
};

export const RULE_TYPES = {
  RELATIVE: 'RELATIVE',
  FIXED_ANNUAL: 'FIXED_ANNUAL',
  WINDOW_BIENNIAL: 'WINDOW_BIENNIAL',
  NONE: 'NONE'
};

export const RULE_LABELS = {
  RELATIVE: '주행거리·기간',
  FIXED_ANNUAL: '매년 고정일',
  WINDOW_BIENNIAL: '2년 유효기간 창',
  NONE: '주기없음'
};

export const RECALL_STATUSES = ['미완료', '예약', '완료', '해당없음'];

export const RECORD_COLUMNS = [
  'id',
  'tx_id',
  'date',
  'category',
  'part_code',
  'title',
  'amount',
  'odometer_km',
  'liters',
  'unit_price',
  'after_pct',
  'is_full',
  'vendor',
  'memo',
  'source',
  'recall_id',
  'created_at',
  'updated_at',
  'deleted_at'
];

export const CYCLE_COLUMNS = [
  'part_code',
  'name',
  'category',
  'rule_type',
  'interval_km',
  'interval_months',
  'fixed_mmdd',
  'window_start_mmdd',
  'window_end_mmdd',
  'base_year',
  'last_date',
  'last_km',
  'note',
  'updated_at'
];

export const RECALL_COLUMNS = [
  'recall_id',
  'title',
  'campaign_no',
  'issued_date',
  'status',
  'completed_date',
  'completed_km',
  'memo',
  'updated_at'
];

export const OBD_COLUMNS = [
  'scan_id',
  'tx_id',
  'timestamp',
  'odometer_km',
  'adapter',
  'vin',
  'rpm',
  'coolant_c',
  'iat_c',
  'boost_bar',
  'egt_pre_dpf_c',
  'battery_v',
  'module_v',
  'fuel_level_pct',
  'accel_pct',
  'egs_oil_c',
  'vtg_front_nm',
  'vtg_target_nm',
  'engine_oil_c',
  'post_ic_c',
  'dpf_soot_g',
  'dpf_ash_g',
  'dpf_diff_bar',
  'dpf_regen_active',
  'dpf_dist_since_km',
  'dpf_avg_regen_km',
  'fuel_l',
  'range_km',
  'battery_soc_pct',
  'ambient_temp_c',
  'start_clt_c',
  'warmup_to_75c_s',
  'min_batt_v',
  'max_clt_c',
  'max_eoil_c',
  'max_atf_c',
  'diffp_idle_hpa',
  'diffp_load_hpa',
  'dpf_regen_interrupted',
  'dtc_stored',
  'dtc_pending',
  'raw_json',
  'memo',
  'source'
];

export const STORAGE_KEYS = {
  GAS_URL: 'gasUrl',
  API_TOKEN: 'apiToken',
  TANK_CAPACITY_L: 'tankCapacityL',
  CURRENT_ODO_KM: 'currentOdometerKm',
  ODO_UPDATED_AT: 'odoUpdatedAt',
  CYCLE_OVERRIDES: 'cycleOverrides',
  VEHICLE_LABEL: 'vehicleLabel',
  VEHICLE_PLATE: 'vehiclePlate',
  VEHICLE_VIN: 'vehicleVin',
  LAST_SYNC_AT: 'lastSyncAt',
  DEMO_MODE: 'demoMode'
};

export const GATT_CANDIDATES = [
  {
    name: 'Vgate/FFF0',
    service: '0000fff0-0000-1000-8000-00805f9b34fb',
    notify: '0000fff1-0000-1000-8000-00805f9b34fb',
    write: '0000fff2-0000-1000-8000-00805f9b34fb'
  },
  {
    name: 'Vgate/18F0',
    service: '000018f0-0000-1000-8000-00805f9b34fb',
    notify: '00002af0-0000-1000-8000-00805f9b34fb',
    write: '00002af1-0000-1000-8000-00805f9b34fb'
  },
  {
    name: 'HM-10/FFE0',
    service: '0000ffe0-0000-1000-8000-00805f9b34fb',
    notify: '0000ffe1-0000-1000-8000-00805f9b34fb',
    write: '0000ffe1-0000-1000-8000-00805f9b34fb'
  }
];

export const F11_ECU = {
  DDE: 0x12,
  EGS: 0x18,
  VTG: 0x19,
  KOMBI: 0x60
};

export const F11_PROBE_WHITELIST = [
  { ecu: 0x60, name: 'KOMBI', did: 'D10D', label: '총 주행거리 후보 (22 D1 0D)' },
  { ecu: 0x60, name: 'KOMBI', did: 'F190', label: 'VIN (22 F1 90)' },
  { ecu: 0x18, name: 'EGS', did: 'DA12', label: '미션오일 온도 (실차검증 22 DA 12)' },
  { ecu: 0x18, name: 'EGS', did: 'F150', label: 'EGS SGBD (0F14B0)' },
  { ecu: 0x19, name: 'VTG', did: '4003', label: 'xDrive 실제 전륜 토크 (실차검증 22 40 03)' },
  { ecu: 0x19, name: 'VTG', did: '4002', label: 'xDrive 목표 전륜 토크 (실차검증 22 40 02)' },
  { ecu: 0x12, name: 'DDE', did: '4034', label: 'DDE 캘리브레이션 ID (22 40 34)' },
  { ecu: 0x12, name: 'DDE', did: '4517', label: '엔진오일 온도 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '4843', label: '인터쿨러 후단 온도 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '44EF', label: 'DPF 전단 배기온도 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '44BE', label: 'DPF 수트 질량 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '44BD', label: 'DPF 오일애쉬 질량 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '44F8', label: 'DPF 차압 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '44BF', label: '마지막 재생 후 거리 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '44C7', label: '평균 재생 주기 (단일 조회 프로브)' },
  { ecu: 0x12, name: 'DDE', did: '4402', label: '구형 N47 오일온도 후보 (참고용)' }
];
