namespace SubZeroDev.PluginKit.Model;

/// <summary>Environment variables a host sets for every app-extension invocation.</summary>
public static class PluginEnvironment
{
    /// <summary>The plugin's cache directory, an absolute path.</summary>
    public const string CacheVariable = "SUBZERODEV_PLUGIN_CACHE";

    /// <summary>The directory artifacts are written to, an absolute path.</summary>
    public const string OutputVariable = "SUBZERODEV_PLUGIN_OUTPUT";
}
