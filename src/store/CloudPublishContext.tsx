import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CloudVaultSettings,
  GooglePhotosAuthStatus,
  PhotoPublishStatusItem,
} from "../types/ipc";
import { useCatalog, useUi } from "./useDarkKnightStore";
import { useStoreInternals } from "./UiContext";
import { applyDiscardMemoryToImportedPhotos } from "../services/discardMemory";

export type PublishModalTab = "publish" | "setup";

export interface CloudPublishContextValue {
  publishModalOpen: boolean;
  publishModalInitialTab: PublishModalTab;
  openPublishModal: (tab?: PublishModalTab) => void;
  closePublishModal: () => void;
  publishStatesById: Record<string, PhotoPublishStatusItem>;
  cloudSettings: CloudVaultSettings | null;
  authStatus: GooglePhotosAuthStatus | null;
  refreshPublishStates: () => Promise<void>;
  refreshCloudState: () => Promise<CloudVaultSettings | null>;
  setCloudSettingsLocal: (next: CloudVaultSettings) => void;
  setAuthStatusLocal: (next: GooglePhotosAuthStatus) => void;
}

const DEFAULT_VALUE: CloudPublishContextValue = {
  publishModalOpen: false,
  publishModalInitialTab: "publish",
  openPublishModal: () => {},
  closePublishModal: () => {},
  publishStatesById: {},
  cloudSettings: null,
  authStatus: null,
  refreshPublishStates: async () => {},
  refreshCloudState: async () => null,
  setCloudSettingsLocal: () => {},
  setAuthStatusLocal: () => {},
};

const CloudPublishContext = createContext<CloudPublishContextValue>(DEFAULT_VALUE);

export const CloudPublishProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { backend, bridgeRef, showToast } = useStoreInternals();
  const { isDesktop } = useUi();
  const { allPhotos } = useCatalog();

  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [publishModalInitialTab, setPublishModalInitialTab] =
    useState<PublishModalTab>("publish");
  const [publishStatesById, setPublishStatesById] = useState<
    Record<string, PhotoPublishStatusItem>
  >({});
  const [cloudSettings, setCloudSettings] = useState<CloudVaultSettings | null>(null);
  const [authStatus, setAuthStatus] = useState<GooglePhotosAuthStatus | null>(null);

  const startupSyncedRef = useRef(false);
  const publishReqSeqRef = useRef(0);

  const refreshPublishStates = useCallback(async () => {
    const fn = backend.listPhotoPublishStates;
    if (typeof fn !== "function") return;
    const seq = ++publishReqSeqRef.current;
    try {
      const items = await fn();
      if (seq !== publishReqSeqRef.current) return;
      const map: Record<string, PhotoPublishStatusItem> = {};
      for (const item of items) {
        map[item.photoId] = item;
      }
      setPublishStatesById(map);
    } catch {
      // Non-fatal: keep existing publish map
    }
  }, [backend]);

  const refreshCloudState = useCallback(async (): Promise<CloudVaultSettings | null> => {
    try {
      const [cfg, auth] = await Promise.all([
        typeof backend.getCloudSettings === "function"
          ? backend.getCloudSettings()
          : Promise.resolve(null),
        typeof backend.getGooglePhotosAuthStatus === "function"
          ? backend.getGooglePhotosAuthStatus()
          : Promise.resolve(null),
      ]);
      if (cfg) setCloudSettings(cfg);
      if (auth) setAuthStatus(auth);
      await refreshPublishStates();
      return cfg;
    } catch {
      return null;
    }
  }, [backend, refreshPublishStates]);

  // Initial load + optional startup auto-sync of Google Drive Negative Vault
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const cfg = await refreshCloudState();
      if (cancelled || startupSyncedRef.current || !isDesktop) return;
      startupSyncedRef.current = true;
      if (!cfg?.vaultFolder || !cfg.autoSyncVaultOnStartup) return;
      if (typeof backend.syncDriveVaultFolder !== "function") return;
      try {
        const res = await backend.syncDriveVaultFolder();
        if (cancelled) return;
        if (res.importedCount > 0) {
          await applyDiscardMemoryToImportedPhotos(res.photos, backend);
          await bridgeRef.current.refreshCatalog();
          window.dispatchEvent(new Event("dk-cache-poll"));
          showToast(
            `Synced ${res.importedCount} new photo${res.importedCount === 1 ? "" : "s"} from Drive Vault`,
            cfg.vaultFolder,
            "success"
          );
        }
      } catch {
        // Silent on startup if Drive volume isn't mounted yet
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [backend, bridgeRef, isDesktop, refreshCloudState, showToast]);

  // Keep Published / Modified badges accurate as photos are edited or removed
  useEffect(() => {
    if (allPhotos.length === 0) {
      publishReqSeqRef.current += 1;
      setPublishStatesById({});
      return;
    }
    const timer = window.setTimeout(() => {
      void refreshPublishStates();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [allPhotos, refreshPublishStates]);

  const openPublishModal = useCallback(
    (tab: PublishModalTab = "publish") => {
      setPublishModalInitialTab(tab === "setup" ? "setup" : "publish");
      setPublishModalOpen(true);
      void refreshCloudState();
    },
    [refreshCloudState]
  );

  const closePublishModal = useCallback(() => {
    setPublishModalOpen(false);
  }, []);

  const value = useMemo<CloudPublishContextValue>(
    () => ({
      publishModalOpen,
      publishModalInitialTab,
      openPublishModal,
      closePublishModal,
      publishStatesById,
      cloudSettings,
      authStatus,
      refreshPublishStates,
      refreshCloudState,
      setCloudSettingsLocal: setCloudSettings,
      setAuthStatusLocal: setAuthStatus,
    }),
    [
      publishModalOpen,
      publishModalInitialTab,
      openPublishModal,
      closePublishModal,
      publishStatesById,
      cloudSettings,
      authStatus,
      refreshPublishStates,
      refreshCloudState,
    ]
  );

  return (
    <CloudPublishContext.Provider value={value}>
      {children}
    </CloudPublishContext.Provider>
  );
};

export function useCloudPublish(): CloudPublishContextValue {
  return useContext(CloudPublishContext);
}
