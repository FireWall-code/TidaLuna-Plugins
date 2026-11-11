import React from "react";
import { LunaSettings, LunaSwitchSetting } from "@luna/ui";
import { settings, persistFlag, unpersistFlag } from ".";

export const Settings = () => {
	const [optimize, setOptimize] = React.useState(settings.optimizeStartup);

	const onChange = React.useCallback(
		(_: React.ChangeEvent<HTMLInputElement>, checked?: boolean) => {
			const value = checked ?? false;
			setOptimize((settings.optimizeStartup = value));
			if (value) void persistFlag();
			else void unpersistFlag();
		},
		[],
	);

	return (
		<LunaSettings>
			<LunaSwitchSetting
				title="Add the launch flag to autostart (fallback)"
				desc="Not needed in normal use: the plugin removes Chromium's media session without restarting TIDAL. Only if that ever fails does it relaunch TIDAL with a flag, and this setting adds that flag to TIDAL's autostart entry to avoid the relaunch. Reversible by turning this off."
				checked={optimize}
				onChange={onChange}
			/>
		</LunaSettings>
	);
};
