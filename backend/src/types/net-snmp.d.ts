declare module 'net-snmp' {
  export const Version1: number;
  export const Version2c: number;

  export const ErrorStatus: {
    NoError: 0;
    TooBig: 1;
    NoSuchName: 2;
    BadValue: 3;
    ReadOnly: 4;
    GeneralError: 5;
    NoAccess: 6;
    WrongType: 7;
    WrongLength: 8;
    WrongEncoding: 9;
    WrongValue: 10;
    NoCreation: 11;
    InconsistentValue: 12;
    ResourceUnavailable: 13;
    CommitFailed: 14;
    UndoFailed: 15;
    AuthorizationError: 16;
    NotWritable: 17;
    InconsistentName: 18;
    [code: number]: string;
  };

  export const ObjectType: {
    Boolean: 1;
    Integer: 2;
    BitString: 3;
    OctetString: 4;
    Null: 5;
    OID: 6;
    IpAddress: 64;
    Counter: 65;
    Counter32: 65;
    Gauge: 66;
    TimeTicks: 67;
    Opaque: 68;
    Counter64: 70;
    NoSuchObject: 128;
    NoSuchInstance: 129;
    EndOfMibView: 130;
    [code: number]: string;
  };

  export interface Varbind {
    oid: string;
    type: number;
    value: unknown;
  }

  export interface SessionOptions {
    port?: number;
    retries?: number;
    timeout?: number;
    transport?: 'udp4' | 'udp6';
    version?: number;
  }

  export interface Session {
    get(oids: string[], callback: (error: Error | null, varbinds?: Varbind[]) => void): void;
    subtree(
      oid: string,
      maxRepetitions: number,
      feedCallback: (varbinds: Varbind[]) => void,
      doneCallback: (error: Error | null) => void,
    ): void;
    close(): void;
  }

  export function createSession(target: string, community: string, options?: SessionOptions): Session;
  export function isVarbindError(varbind: Varbind): boolean;
  export function varbindError(varbind: Varbind): string;
}
