import type { InterfaceDto } from '@nettopo-rtg/shared';

export const HEAVY_OLT_INTERFACE_THRESHOLD = 150;
const VIRTUAL_ONU_SUFFIX_RE = /:\d+$/;

export function isVirtualOnuInterface(
  iface: Pick<InterfaceDto, 'ifName' | 'ifDescr'>,
): boolean {
  const name = (iface.ifName ?? '').trim();
  const descr = (iface.ifDescr ?? '').trim();
  return VIRTUAL_ONU_SUFFIX_RE.test(name) || VIRTUAL_ONU_SUFFIX_RE.test(descr);
}
