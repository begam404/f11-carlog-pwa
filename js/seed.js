import { RULE_TYPES } from './config.js';

/**
 * 차계부 초기 시드 데이터.
 *
 * 공개 저장소에는 개인 주행·정비·리콜·OBD 이력을 포함하지 않는다.
 * 앱을 처음 열면 빈 상태로 시작하며, ⚙ 설정에서 GAS Web App URL과 API 토큰을
 * 입력해 Google Sheets(F11 차계부 DB)와 동기화하면 실제 기록을 불러온다.
 * (또는 설정의 "초기 데이터 가져오기 (CSV / JSON)"로 내보낸 파일을 적재한다.)
 */
export function buildSeedData() {
  const records = [];
  const cycles = [];
  const recalls = [];
  const obdScans = [];

  return { records, cycles, recalls, obdScans };
}
