export type Subject = { Id: string; Name: string };
export type Templates = { Common: string[]; BySubject: Record<string, string[]>; Keypad: string[] };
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
      quickExportPath: string;
      autoCheckUpdates: boolean;
      includePrerelease: boolean;
      onboardingCompleted: boolean;
      themeTop: string;
      themeBottom: string;
      themeColor?: string;
    };
    Subjects: { items: Subject[] };
    Templates: Templates;
    Tags: { items: HomeworkTag[] };
  };
};
export type DataFile = "Settings.json" | "Homework.json";
export type SettingsPage = "Basic" | "Appearance" | "Subjects" | "Templates" | "Tags" | "Updates" | "About";
