/**
 * IBM i message returned by a CL command or a program call.
 */
export interface IBMiMessage {
  id:               string;   // e.g. "CPF2105"
  type:             number;   // message type
  severity:         number;   // 0-99
  text:             string;   // message text (first level)
  /** Second-level text ("Cause . . . Recovery . . ."), only in the extended format. */
  help?:            string;
  fileName:         string;   // message file
  libraryName:      string;   // library of the message file
  substitutionData: Buffer;   // raw substitution data
  /**
   * CCSID of the text declared by the server in the message (format 0x06
   * only: Signon Server and Command Server at DS level < 10). Diagnostic: the
   * text is decoded with this CCSID only if it is available.
   */
  ccsid?:           number;
}

/**
 * Result of running a CL command.
 */
export interface CommandResult {
  success:   boolean;
  rc:        number;
  messages:  IBMiMessage[];
  jobName:   string;
}