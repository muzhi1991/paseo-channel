export function installServiceFiles(options: {
  targetRoot: string;
  names: string[];
  readSource: (name: string, file: string) => Buffer | Promise<Buffer>;
  includeExample?: boolean;
}): Promise<void>;
