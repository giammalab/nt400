/**
 * Usage types of an IBM i program parameter.
 */

/**
 * NOTE on the CCSID of the data:
 * the input/output data of the parameters are raw bytes —
 * the library does no automatic conversion.
 * If the parameter contains text, the user must
 * supply the bytes in the right CCSID for the server
 * (typically the serverCCSID received from the signon).
 * For binary or numeric data the CCSID is not relevant.
 */

export const ParameterUsage = {
  INPUT:  1,
  OUTPUT: 2,
  INOUT:  3,
} as const;

export type ParameterUsageType = typeof ParameterUsage[keyof typeof ParameterUsage];

/**
 * Parameter of an IBM i program.
 *
 * Corresponds to ProgramParameter.java in JT400.
 */
export class ProgramParameter {
  readonly usage:           ParameterUsageType;
  readonly inputData:       Buffer | null;
  readonly outputDataLength: number;
  outputData:               Buffer | null = null;

  // Internal fields used while building the datastream
  _length:             number = 0;
  _maxLength:          number = 0;
  _usage:              number = 0;
  _compressedInput:    Buffer | null = null;

  /**
   * Input parameter.
   */
  static input(data: Buffer): ProgramParameter {
    return new ProgramParameter(ParameterUsage.INPUT, data, 0);
  }

  /**
   * Output parameter.
   * @param outputDataLength size in bytes of the output buffer
   */
  static output(outputDataLength: number): ProgramParameter {
    return new ProgramParameter(ParameterUsage.OUTPUT, null, outputDataLength);
  }

  /**
   * Input/output parameter.
   * @param data           input data
   * @param outputDataLength size in bytes of the output buffer
   */
  static inout(data: Buffer, outputDataLength: number): ProgramParameter {
    return new ProgramParameter(ParameterUsage.INOUT, data, outputDataLength);
  }

  private constructor(
    usage:            ParameterUsageType,
    inputData:        Buffer | null,
    outputDataLength: number
  ) {
    this.usage            = usage;
    this.inputData        = inputData;
    this.outputDataLength = outputDataLength;
  }

  getOutputDataLength(): number { return this.outputDataLength; }
  getInputData():  Buffer | null { return this.inputData; }
  getMaxLength():  number {
    return Math.max(
      this.inputData?.length ?? 0,
      this.outputDataLength
    );
  }
}
