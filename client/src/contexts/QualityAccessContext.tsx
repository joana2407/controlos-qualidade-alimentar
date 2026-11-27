import React, { createContext, useContext } from "react";
import type { QualityExternalPanelKey, QualityPanelKey } from "@shared/quality-panel-access";

export type QualityOperatorProfile = {
  id: number;
  name: string;
  title: string;
  role: "technician" | "manager" | "viewer";
  panelAccess?: QualityPanelKey[];
  externalPanelAccess?: QualityExternalPanelKey[];
};

type QualityAccessValue = {
  activeProfile: QualityOperatorProfile | null;
  canManage: boolean;
  canOperate: boolean;
  canRegister?: boolean;
};

const QualityAccessContext = createContext<QualityAccessValue>({ activeProfile: null, canManage: false, canOperate: false });

export function QualityAccessProvider({ value, children }: { value: QualityAccessValue; children: React.ReactNode }) {
  const canRegister = value.canRegister ?? Boolean(value.activeProfile && value.activeProfile.role !== "viewer" && value.canOperate);
  return <QualityAccessContext.Provider value={{ ...value, canRegister }}>{children}</QualityAccessContext.Provider>;
}

export function useQualityAccess() {
  return useContext(QualityAccessContext);
}
