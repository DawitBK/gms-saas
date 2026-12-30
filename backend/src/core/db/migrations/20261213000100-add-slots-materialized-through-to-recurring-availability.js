'use strict';

/**
 * Where each availability rule's slots have been written up to.
 *
 * A rule turns into bookable time slots only when it is created, edited or its office's time zone changes, and only for a 45-day window from
 * that moment. Nothing rolled the window forward, so a recurring rule stopped producing bookable slots 45 days after its last edit and guests
 * saw an empty calendar for a host whose rule was still active (found 2026-12-13).
 *
 * The roll-forward job needs to know, per rule, the last date already written, so that it adds only the dates beyond it and never writes
 * again a slot a host deliberately deleted inside the window. This column is that date (in the office's time zone). It is nullable and
 * additive: existing rows are filled in by the job's first run from the rule's latest existing slot, and nothing reads it before then.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('recurring_availability');
    if (table.slots_materialized_through) return;

    await queryInterface.addColumn('recurring_availability', 'slots_materialized_through', {
      type: Sequelize.DATEONLY,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    const table = await queryInterface.describeTable('recurring_availability');
    if (!table.slots_materialized_through) return;
    await queryInterface.removeColumn('recurring_availability', 'slots_materialized_through');
  },
};
