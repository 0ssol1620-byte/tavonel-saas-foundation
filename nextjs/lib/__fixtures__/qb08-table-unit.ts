/*
  Verbatim text of retrieval-unit-a31a40dba033b0427fe289a7a27c8455 (`a31a40db`), the
  Table 1 unit from cand-031.pdf page 8 that ranked #1 for Wave 2 R4 `q-b08`. It is the
  pre-#526 compiled layout: the OCR title row is the GFM header, `SENSOR | TEST GAS | ...`
  is the first body row, and the merged first-column labels sit on data rows 1, 9 and 13
  (0-based 0, 8, 12) instead of the group starts 1, 6 and 11 (0, 5, 10). Worlds compiled
  before #526 still store this raw text even though compile-time normalization now exists.
*/
export const QB08_TABLE_UNIT_TEXT = [
  "|  Characteristics of Ammonia Sensors.  |   |   |   |   |",
  "| --- | --- | --- | --- | --- |",
  "|  SENSOR | TEST GAS | BASELINE (ppm NH₃ equiv) | NH₃ RESPONSE (nA ppm⁻¹) | Cross Sensitivity (%)  |",
  "|  1. LiCl/NaCl | 41.3 ppm NH₃/air | 7.6 | 63 |   |",
  "|   |  191 ppm CO/air |  |  | -0.2  |",
  "|   |  5% CO₂/air |  |  | zero  |",
  "|   |  183 ppm H₂/air |  |  | zero.  |",
  "|   |  194 ppm SO₂/N₂ |  |  | 196  |",
  "|   |  41.3 ppm NH₃/air | 2.6 | 90 |   |",
  "|   |  191 ppm CO/air |  |  | 0.1  |",
  "|   |  5% CO₂/air |  |  | zero  |",
  "|  2. LiCl/NaCl/I₂ | 207 ppm H₂/air |  |  | -0.1  |",
  "|   |  194 ppm SO₂/air |  |  | 105  |",
  "|   |  48.9 ppm NH₃/air | 5.5 | 90 |   |",
  "|   |  195 ppm CO/air |  |  | Zero  |",
  "|  3. LiCl/NaCl/I₂/starch | 5% CO₂/air |  |  | zero  |",
  "|   |  188 ppm H₂/air |  |  | Zero  |",
  "|   |  194 ppm SO₂/air |  |  | 105  |",
].join("\n");
