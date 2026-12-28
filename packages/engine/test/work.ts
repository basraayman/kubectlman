/**
 * How much of the processor a calculation takes, in milliseconds. A stopwatch also counts what a busy
 * computer does in between: on one of GitHub's Macs, half a second of work once took four.
 */
export function work(calculation: () => void): number {
  const before = process.cpuUsage();
  calculation();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}
