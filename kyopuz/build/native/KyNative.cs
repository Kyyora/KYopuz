using System.Collections;
using System.Collections.Specialized;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Microsoft.UI.Xaml.Data;
using WinRT;

namespace Kopuz.KY;

/// <summary>
/// Only in the native build (kyopuz/build/native.ps1 puts it there). What Windows may ask one of our objects is worked out
/// while the app is built, but a type that takes its parts from another, such as an array of Choice of T, is missed, and
/// a list of those would show empty. Whatever was missed is answered here for lists, for those that are read as they are
/// scrolled, and for objects that announce their changes, which is all the interface ever asks.
/// </summary>
internal static class KyNative
{
    private static readonly ComWrappers.ComInterfaceEntry Vector = new() { IID = ABI.System.Collections.IListMethods.IID, Vtable = ABI.System.Collections.IListMethods.AbiToProjectionVftablePtr };
    private static readonly ComWrappers.ComInterfaceEntry Iterable = new() { IID = ABI.System.Collections.IEnumerableMethods.IID, Vtable = ABI.System.Collections.IEnumerableMethods.AbiToProjectionVftablePtr };
    private static readonly ComWrappers.ComInterfaceEntry Announces = new() { IID = ABI.System.ComponentModel.INotifyPropertyChangedMethods.IID, Vtable = ABI.System.ComponentModel.INotifyPropertyChangedMethods.AbiToProjectionVftablePtr };
    private static readonly ComWrappers.ComInterfaceEntry Grows = new() { IID = ABI.Microsoft.UI.Xaml.Data.ISupportIncrementalLoadingMethods.IID, Vtable = ABI.Microsoft.UI.Xaml.Data.ISupportIncrementalLoadingMethods.AbiToProjectionVftablePtr };
    private static readonly ComWrappers.ComInterfaceEntry Changes = new() { IID = ABI.System.Collections.Specialized.INotifyCollectionChangedMethods.IID, Vtable = ABI.System.Collections.Specialized.INotifyCollectionChangedMethods.AbiToProjectionVftablePtr };

#pragma warning disable CA2255 // it has to be in place before the first object crosses over
    [ModuleInitializer]
#pragma warning restore CA2255
    internal static void Begin() => ComWrappersSupport.RegisterTypeComInterfaceEntriesLookup(Find!);

    private static ComWrappers.ComInterfaceEntry[]? Find(Type type)
    {
        var entries = new List<ComWrappers.ComInterfaceEntry>(4);
        if (typeof(IList).IsAssignableFrom(type)) entries.Add(Vector);
        if (typeof(IEnumerable).IsAssignableFrom(type) && type != typeof(string)) entries.Add(Iterable);
        if (typeof(INotifyPropertyChanged).IsAssignableFrom(type)) entries.Add(Announces);
        if (typeof(INotifyCollectionChanged).IsAssignableFrom(type)) entries.Add(Changes);
        if (typeof(ISupportIncrementalLoading).IsAssignableFrom(type)) entries.Add(Grows);   // the rest of a long list
        if (KySelfTest.On) lock (KySelfTest.Missed) KySelfTest.Missed.Add($"{type.FullName}{(entries.Count > 0 ? " (answered)" : "")}");
        return entries.Count > 0 ? entries.ToArray() : null;
    }
}
