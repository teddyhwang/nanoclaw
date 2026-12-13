import { getMessagingGroupByPlatform } from '../db/messaging-groups.js';

// Snapshot the delivery route before transport I/O. A successful send may
// outlive its original binding. Missing observation data must not cause
// delivery to fail or be retried; it only disqualifies historical writes.
export async function observedRoute(channel: string, platform: string, instance: string) {
  try {
    const group = await getMessagingGroupByPlatform(channel, platform, instance);
    if (
      group?.id &&
      group.channel_type === channel &&
      group.platform_id === platform &&
      group.instance === instance &&
      !group.denied_at &&
      !group.detached_at
    ) {
      return { instance, messagingGroupId: group.id };
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- no observation authority on lookup failure
  } catch {
    return { instance };
  }
  return { instance };
}
