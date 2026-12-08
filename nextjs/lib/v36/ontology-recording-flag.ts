/* W36-11: the ontology recording flag its two routes share. Read by the routes, never by the contract module. */

export const ONTOLOGY_RECORDING_FLAG = "TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED";

/** Exactly "true" turns the routes on; anything else, unset included, leaves them 404 as before. */
export const ontologyRecordingEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env[ONTOLOGY_RECORDING_FLAG] === "true";
