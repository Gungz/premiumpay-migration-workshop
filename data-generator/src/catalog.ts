import type { Market } from '../../node-ts/src/domain/markets.ts';
import type { Frequency, PaymentMethod } from '../../node-ts/src/domain/types.ts';

/* Reference data for realistic-looking SG / ID records. All names and identifiers are synthetic. */
export const GIVEN: Record<Market, string[]> = {
  SG: ['Wei Ming', 'Jia Hui', 'Kai Xiang', 'Mei Ling', 'Jun Jie', 'Hui Min', 'Siew Lan', 'Zhi Hao', 'Nurul', 'Siti Aishah', 'Muhammad Faris', 'Hafiz', 'Priya', 'Arjun', 'Kavitha', 'Ravi', 'Daniel', 'Rachel', 'Marcus', 'Grace'],
  ID: ['Budi', 'Siti', 'Agus', 'Dewi', 'Rizky', 'Putri', 'Andi', 'Wulan', 'Hendra', 'Ayu', 'Fajar', 'Indah', 'Yoga', 'Ratna', 'Bayu', 'Lestari', 'Dimas', 'Nur', 'Eko', 'Fitri'],
};
export const FAMILY: Record<Market, string[]> = {
  SG: ['Tan', 'Lim', 'Lee', 'Ng', 'Ong', 'Wong', 'Goh', 'Chua', 'Koh', 'Teo', 'binte Ahmad', 'bin Ismail', 'Rahman', 'Pillai', 'Nair', 'Kumar', 'Fernandez', 'Chen', 'Yeo', 'Sim'],
  ID: ['Santoso', 'Wijaya', 'Rahmawati', 'Saputra', 'Hidayat', 'Kusuma', 'Pratama', 'Siregar', 'Nasution', 'Halim', 'Gunawan', 'Lubis', 'Setiawan', 'Purnomo', 'Hakim', 'Utami', 'Sihombing', 'Wibowo', 'Susanto', 'Harahap'],
};
export const CITIES: Record<Market, string[]> = {
  SG: ['Singapore'],
  ID: ['Jakarta', 'Surabaya', 'Bandung', 'Medan', 'Semarang', 'Makassar', 'Denpasar', 'Yogyakarta', 'Palembang', 'Balikpapan'],
};
export const EMAIL_DOMAIN: Record<Market, string> = { SG: 'example.sg', ID: 'example.co.id' };
export const PRODUCTS: Record<Market, Array<readonly [string, number]>> = {
  SG: [['TERM_LIFE_20', 0.35], ['HEALTH_SHIELD', 0.25], ['WHOLE_LIFE', 0.15], ['CI_PLUS', 0.15], ['ENDOWMENT_10', 0.1]],
  ID: [['TERM_LIFE_20', 0.25], ['HEALTH_SHIELD', 0.25], ['MOTOR_COMPREHENSIVE', 0.25], ['PERSONAL_ACCIDENT', 0.15], ['CI_PLUS', 0.1]],
};
export const FREQUENCIES: Array<readonly [Frequency, number]> = [['MONTHLY', 0.7], ['QUARTERLY', 0.2], ['ANNUAL', 0.1]];
export const METHODS: Record<Market, Array<readonly [PaymentMethod, number]>> = {
  SG: [['CARD', 0.5], ['BANK_TRANSFER', 0.25], ['QR', 0.25]],
  ID: [['VIRTUAL_ACCOUNT', 0.45], ['QR', 0.25], ['CARD', 0.15], ['BANK_TRANSFER', 0.15]],
};
export const FAILURE_REASONS: Record<PaymentMethod, string[]> = {
  CARD: ['CARD_DECLINED', 'INSUFFICIENT_FUNDS', '3DS_FAILED'],
  BANK_TRANSFER: ['ACCOUNT_CLOSED', 'INSUFFICIENT_FUNDS'],
  VIRTUAL_ACCOUNT: ['VA_EXPIRED'],
  QR: ['QR_EXPIRED', 'USER_CANCELLED'],
};
export const HOSPITALS: Record<Market, string[]> = {
  SG: ['Mount Elizabeth Hospital', 'Singapore General Hospital', 'Tan Tock Seng Hospital', 'Gleneagles Hospital', 'Changi General Hospital', 'National University Hospital', 'Raffles Hospital'],
  ID: ['RS Pondok Indah', 'RS Siloam Kebon Jeruk', 'RSUP Dr. Sardjito', 'RS Premier Surabaya', 'RS Mayapada', 'RS Hermina Bandung', 'RSUP H. Adam Malik'],
};
export const CLAIM_TYPES: Record<string, Array<readonly [string, number]>> = {
  DEFAULT: [['HOSPITALISATION', 0.45], ['OUTPATIENT', 0.25], ['ACCIDENT', 0.2], ['CRITICAL_ILLNESS', 0.08], ['DEATH', 0.02]],
  MOTOR_COMPREHENSIVE: [['MOTOR_OWN_DAMAGE', 0.6], ['MOTOR_THIRD_PARTY', 0.3], ['ACCIDENT', 0.1]],
};
export const DIAGNOSES = ['dengue fever', 'appendicitis', 'pneumonia', 'fractured wrist', 'gastroenteritis', 'kidney stones', 'typhoid fever', 'knee ligament tear', 'cataract surgery', 'migraine', 'heart attack', 'leptospirosis', 'chikungunya', 'slipped disc'];
export const MOTOR_EVENTS = ['rear-ended at a traffic light', 'scraped in a basement car park', 'flood damage after heavy rain', 'side mirror broken by a motorcycle', 'collision at a roundabout', 'windscreen cracked by debris on the toll road'];
