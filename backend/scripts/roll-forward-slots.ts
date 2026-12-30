import { AvailabilityService } from '../src/modules/scheduling/availability.service';
import { sequelize } from '../src/infrastructure/database/sequelize';

/**
 * Runs the availability roll-forward once, now: every rule's slots are written up to the horizon (AVAILABILITY_HORIZON_DAYS, default 45 days),
 * adding only dates after what was already written and never touching an existing slot or bringing back one a host deleted.
 * The API process runs the same job on a timer (AVAILABILITY_ROLL_FORWARD_INTERVAL_MS, default every 6 hours); this is for running it by hand,
 * for example right after a deployment. Safe to run any number of times.
 *
 *   npm run slots:roll-forward          (development)
 *   npm run slots:roll-forward:prod     (production env file)
 */
async function main() {
  await sequelize.authenticate();
  const result = await new AvailabilityService().rollForwardSlots();
  console.log('Availability roll-forward:', JSON.stringify(result));
  await sequelize.close();
  if (result.failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Failed to roll availability slots forward:', err);
  process.exit(1);
});
