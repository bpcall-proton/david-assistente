package it.bpcall.david;

import android.Manifest;
import android.database.Cursor;
import android.provider.ContactsContract.CommonDataKinds.Email;
import android.provider.ContactsContract.CommonDataKinds.Organization;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import android.provider.ContactsContract.Data;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.LinkedHashMap;
import java.util.Map;

/** Legge la rubrica del telefono (nome, primo numero, prima email, azienda) dopo il permesso ai contatti. */
@CapacitorPlugin(name = "PhoneContacts", permissions = { @Permission(strings = { Manifest.permission.READ_CONTACTS }, alias = "contacts") })
public class PhoneContactsPlugin extends Plugin {

    @PluginMethod
    public void getContacts(PluginCall call) {
        if (getPermissionState("contacts") != PermissionState.GRANTED) {
            requestPermissionForAlias("contacts", call, "contactsPermission");
            return;
        }
        read(call);
    }

    @PermissionCallback
    private void contactsPermission(PluginCall call) {
        if (getPermissionState("contacts") == PermissionState.GRANTED) read(call);
        else call.reject("Permesso ai contatti negato", "DENIED");
    }

    private void read(PluginCall call) {
        Map<Long, JSObject> byId = new LinkedHashMap<>();
        String[] cols = { Data.CONTACT_ID, Data.DISPLAY_NAME, Data.MIMETYPE, Data.DATA1, Phone.NORMALIZED_NUMBER };
        String where = Data.MIMETYPE + " IN (?,?,?)";
        String[] args = { Phone.CONTENT_ITEM_TYPE, Email.CONTENT_ITEM_TYPE, Organization.CONTENT_ITEM_TYPE };
        try (Cursor c = getContext().getContentResolver().query(Data.CONTENT_URI, cols, where, args, Data.IS_PRIMARY + " DESC")) {
            while (c != null && c.moveToNext()) {
                long id = c.getLong(0);
                boolean phone = Phone.CONTENT_ITEM_TYPE.equals(c.getString(2));
                // Numero internazionale (+39...) quando Android lo conosce, così il prefisso non si perde.
                String value = phone && c.getString(4) != null ? c.getString(4) : c.getString(3);
                if (value == null || value.trim().isEmpty()) continue;
                JSObject o = byId.get(id);
                if (o == null) {
                    o = new JSObject();
                    o.put("name", c.getString(1));
                    byId.put(id, o);
                }
                String key = phone ? "phone" : Email.CONTENT_ITEM_TYPE.equals(c.getString(2)) ? "email" : "company";
                if (!o.has(key)) o.put(key, value.trim());
            }
        } catch (Exception e) {
            call.reject("Non riesco a leggere la rubrica: " + e.getMessage());
            return;
        }
        JSArray list = new JSArray();
        for (JSObject o : byId.values()) list.put(o);
        JSObject ret = new JSObject();
        ret.put("contacts", list);
        call.resolve(ret);
    }
}
