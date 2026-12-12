// Use the scheduled timestamp, not the actual start, so delayed events keep their slot.
export function isFourHourSlot(scheduledTime) {
	const time = new Date(scheduledTime);
	return time.getUTCMinutes() === 0 && time.getUTCHours() % 4 === 0;
}
