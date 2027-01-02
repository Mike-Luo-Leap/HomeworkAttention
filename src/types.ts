export type Subject = { Id: string; Name: string };
export type Templates = { Common: string[]; BySubject: Record<string, string[]> };
export type HomeworkTag = { Id: string; Name: string; Color: string };
export type HomeworkItem = {
  Id: string;
  SubjectId: string;
  ContentHtml: string;
  DueAt: string;
  CreatedAt: string;
  UpdatedAt: string;
  Tags?: string[];
};
export type ThemePalette = { top: string; bottom: string };
export type Settings = {
  Pages: {
    Basic: {
      alwaysOnBottom: boolean;
      windowTitle: string;
      zoom: number;
      contentScale: number;
      boardOpacity: number;
      hideDueDate: boolean;
      hideHomeworkCount: boolean;
      compactMode: boolean;
      autoFontSize: boolean;
      disableWindowCorners: boolean;
      quickExportPath: string;
      webShare: boolean;
      cloudShare: boolean;
      autoCheckUpdates: boolean;
      includePrerelease: boolean;
      onboardingCompleted: boolean;
      themeTop: string;
      themeBottom: string;
      themeColor?: string;
    };
    Subjects: { items: Subject[] };
    Templates: Templates;
    QuickPhrases: { items: string[]; initialized?: boolean };
    Tags: { items: HomeworkTag[] };
  };
};
export type WebShareStatus = {
  enabled: boolean;
  phase: string;
  publicUrl: string;
  localUrl: string;
  message: string;
};
export type CloudShareStatus = {
  enabled: boolean;
  phase: string;
  publicUrl: string;
  message: string;
};
export type DataFile = "Settings.json" | "Homework.json";
export type SettingsPage =
  | "Basic"
  | "Subjects"
  | "Templates"
  | "Tags"
  | "Experimental"
  | "Appearance"
  | "Updates"
  | "About";
